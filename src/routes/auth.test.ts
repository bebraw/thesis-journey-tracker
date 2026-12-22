import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedTestUsers, loginWithPassword } from "../../tests/helpers/auth";
import { MockD1Database } from "../../tests/helpers/mock-d1";
import { sameOriginRequest } from "../../tests/helpers/request";
import { getVerifiedSession, SESSION_COOKIE, SESSION_TTL_SECONDS } from "../auth";

vi.mock("../../.generated/styles.css", () => ({ default: "" }));
vi.mock("../favicon.ico", () => ({ default: new ArrayBuffer(0) }));

type WorkerFetch = (typeof import("../worker"))["default"]["fetch"];

describe("multi-user access control", () => {
  let env: { DB: MockD1Database; SESSION_SECRET: string; APP_ENCRYPTION_SECRET: string };
  let fetchHandler: WorkerFetch;

  beforeEach(async () => {
    vi.resetModules();
    const workerModule = await import("../worker");
    fetchHandler = workerModule.default.fetch;
    env = {
      DB: new MockD1Database(),
      SESSION_SECRET: "test-session-secret-with-at-least-32-bytes",
      APP_ENCRYPTION_SECRET: "test-app-encryption-secret-with-32-bytes",
    };
    await seedTestUsers(env.DB, [
      { name: "Advisor", password: "editor-password", role: "editor", isAdmin: true, canSupervise: true, assignment: "supervisor" },
      { name: "Professor", password: "readonly-password", role: "readonly", assignment: "advisor" },
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renames only the signed-in account and refreshes its browser session", async () => {
    const oldCookie = await loginWithPassword(fetchHandler, env, "Professor", "readonly-password");
    const verify = (cookie: string) =>
      getVerifiedSession(new Request("http://localhost/", { headers: { cookie } }), env.SESSION_SECRET, SESSION_COOKIE);
    const originalSession = await verify(oldCookie);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const submit = (cookie: string, name: string, originalName = "Professor") =>
      fetchHandler(
        sameOriginRequest("http://localhost/account", {
          method: "POST",
          headers: { cookie },
          body: new URLSearchParams({ name, originalName, accountId: "1", isAdmin: "yes", role: "editor" }),
        }),
        env,
      );
    expect((await submit("", "New")).headers.get("location")).toBe("/login");
    expect(
      (await fetchHandler(new Request("http://localhost/account", { method: "POST", headers: { cookie: oldCookie } }), env)).status,
    ).toBe(403);
    const unchanged = await submit(oldCookie, " Professor ");
    expect(unchanged.headers.get("location")).toContain("Username+unchanged.");
    expect(unchanged.headers.get("set-cookie")).toBeNull();
    for (const invalid of ["   ", "A\nB", "x".repeat(101), "aDvIsOr"]) {
      expect((await submit(oldCookie, invalid)).headers.get("location")).toContain("error=");
    }
    const before = env.DB.appUsers.find((user) => user.name === "Professor")!;
    const changed = await submit(oldCookie, "  Väinö Mäki ");
    expect(changed.headers.get("location")).toContain("notice=");
    const freshCookie = changed.headers.get("set-cookie")!.split(";")[0]!;
    expect((await verify(freshCookie))?.expiresAt).toBe(originalSession!.expiresAt);
    expect(Number(changed.headers.get("set-cookie")!.match(/Max-Age=(\d+)/)?.[1])).toBeLessThan(SESSION_TTL_SECONDS);
    expect(env.DB.appUsers.find((user) => user.id === before.id)).toMatchObject({
      name: "Väinö Mäki",
      session_version: before.session_version + 1,
      password_hash: before.password_hash,
      role: "readonly",
      is_admin: 0,
    });
    expect(env.DB.appUsers[0]?.name).toBe("Advisor");
    const dashboard = (cookie: string) => fetchHandler(new Request("http://localhost/", { headers: { cookie } }), env);
    expect((await dashboard(oldCookie)).headers.get("location")).toBe("/login");
    expect(await (await dashboard(freshCookie)).text()).toContain("Base Student");
    expect((await submit(freshCookie, "Stale tab", "Professor")).headers.get("location")).toContain("error=");
    expect(await loginWithPassword(fetchHandler, env, "Professor", "readonly-password")).toBe("");
    expect(await loginWithPassword(fetchHandler, env, "VÄINÖ MÄKI", "readonly-password")).toContain("thesis_session=");
  });

  it("lets legacy Unicode-equivalent usernames sign in with their exact spelling", async () => {
    await seedTestUsers(env.DB, [
      { name: "ÄITI", role: "readonly", password: "first-legacy-password" },
      { name: "äiti", role: "readonly", password: "second-legacy-password" },
    ]);
    expect(await loginWithPassword(fetchHandler, env, "ÄITI", "first-legacy-password")).toContain("thesis_session=");
    expect(await loginWithPassword(fetchHandler, env, "äiti", "second-legacy-password")).toContain("thesis_session=");
  });

  it("serves a CSP-compatible application shell with security headers", async () => {
    const loginResponse = await fetchHandler(new Request("http://localhost/login"), env);
    const loginBody = await loginResponse.text();

    expect(loginResponse.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(loginResponse.headers.get("x-content-type-options")).toBe("nosniff");
    expect(loginResponse.headers.has("strict-transport-security")).toBe(false);
    expect(loginBody).toContain('<script src="/app.js"></script>');
    expect(loginBody).toContain('<link rel="stylesheet" href="/styles.css?v=2">');
    const stylesResponse = await fetchHandler(new Request("http://localhost/styles.css?v=2"), env);
    expect(stylesResponse.status).toBe(200);
    expect(stylesResponse.headers.get("cache-control")).toBe("no-cache");
    expect(loginBody).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(loginBody).not.toMatch(/\son[a-z]+=/i);

    const appScriptResponse = await fetchHandler(new Request("http://localhost/app.js"), env);
    const appScript = await appScriptResponse.text();
    expect(appScriptResponse.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(appScriptResponse.headers.get("cache-control")).toBe("no-cache");
    expect(appScriptResponse.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(appScript).toContain("data-copy-field");
    expect(appScript).toContain("data-confirm-message");

    const secureResponse = await fetchHandler(new Request("https://tracker.example.edu/login"), env);
    expect(secureResponse.headers.get("strict-transport-security")).toBe("max-age=31536000");
  });

  it("redirects non-local HTTP before origin, database, or authentication handling", async () => {
    const response = await fetchHandler(
      new Request("http://tracker.example.edu/actions/add-student?return=%2F%3Fview%3Dphases", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "http://attacker.example",
        },
        body: new URLSearchParams({ name: "Plaintext attempt" }),
      }),
      env,
    );

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("https://tracker.example.edu/actions/add-student?return=%2F%3Fview%3Dphases");
    await expect(response.text()).resolves.toBe("");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.has("strict-transport-security")).toBe(false);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(env.DB.sessionConstraints).toEqual([]);
    expect(env.DB.calls).toEqual([]);
  });

  it.each([
    "http://localhost:8787/styles.css",
    "http://app.localhost:8787/styles.css",
    "http://127.0.0.1:8787/styles.css",
    "http://0.0.0.0:8787/styles.css",
    "http://[::1]:8787/styles.css",
  ])("allows local HTTP development at %s", async (requestUrl) => {
    const response = await fetchHandler(new Request(requestUrl), env);

    expect(response.status).toBe(200);
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.has("strict-transport-security")).toBe(false);
  });

  it("does not treat a localhost-looking production hostname as local", async () => {
    const response = await fetchHandler(new Request("http://localhost.example/styles.css"), env);

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("https://localhost.example/styles.css");
  });

  it("pins D1 sessions to the primary and retires legacy client bookmarks", async () => {
    const ordinaryResponse = await fetchHandler(new Request("http://localhost/styles.css"), env);
    expect(ordinaryResponse.headers.getSetCookie()).toEqual([]);
    expect(env.DB.sessionConstraints).toEqual(["first-primary"]);

    env.DB.sessionConstraints = [];
    const legacyResponse = await fetchHandler(
      new Request("https://tracker.example.edu/login", {
        headers: { cookie: "thesis_d1_bookmark=attacker-controlled-bookmark" },
      }),
      env,
    );

    expect(env.DB.sessionConstraints).toEqual(["first-primary"]);
    expect(legacyResponse.headers.get("cache-control")).toBe("no-store");
    expect(legacyResponse.headers.getSetCookie()).toEqual([
      expect.stringContaining(
        "thesis_d1_bookmark=; HttpOnly; Secure; Path=/; SameSite=Lax; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0",
      ),
    ]);
  });

  it("rejects missing and cross-origin mutations before any database access", async () => {
    const requests = [
      new Request("https://tracker.example.edu/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ name: "Advisor", password: "wrong-password" }),
      }),
      new Request("https://tracker.example.edu/actions/add-student", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "https://attacker.example",
        },
        body: new URLSearchParams({ name: "Injected Student", degreeType: "msc" }),
      }),
    ];

    for (const request of requests) {
      const response = await fetchHandler(request, env);

      expect(response.status).toBe(403);
      await expect(response.text()).resolves.toBe("Forbidden");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000");
      expect(response.headers.has("set-cookie")).toBe(false);
    }

    expect(env.DB.calls).toHaveLength(0);
    expect(env.DB.loginAttempts).toHaveLength(0);
    expect(env.DB.students).toHaveLength(1);
    expect(env.DB.appUsers.map((user) => user.session_version)).toEqual([1, 1]);
  });

  it("shows a readonly dashboard for readonly accounts", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Professor", "readonly-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    const response = await fetchHandler(
      new Request("http://localhost/", {
        headers: { cookie },
      }),
      env,
    );

    const body = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("script-src-attr 'none'");
    expect(body).toContain("Signed in as Professor");
    expect(body).toContain('<script src="/dashboard.js" defer></script>');
    expect(body).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(body).not.toMatch(/\son[a-z]+=/i);
    expect(body).toContain("Read-only");
    expect(body).toContain("Base Student");
    expect(body).not.toContain("Add student");
    expect(body).not.toContain("Data tools");
    expect(body).toContain("Select a student from the table to view details, supervision logs, and phase history.");
  });

  it("gives an unassigned administrator a management roster and an empty personal dashboard", async () => {
    await seedTestUsers(env.DB, [{ name: "Manager", password: "manager-password", role: "readonly", isAdmin: true }]);
    const cookie = await loginWithPassword(fetchHandler, env, "Manager", "manager-password");
    const visit = (path: string) => fetchHandler(new Request(`http://localhost${path}`, { headers: { cookie } }), env);
    const dashboard = await (await visit("/")).text();
    expect(dashboard).toContain("Manage access");
    expect(dashboard).not.toContain("Base Student");
    expect(dashboard).not.toContain("Add student");
    expect((await visit("/partials/student/1")).status).toBe(404);
    expect(await (await visit("/access")).text()).toContain("Base Student");
    expect((await visit("/data-tools")).status).toBe(200);
  });

  it("limits a supervisor's report and team roster to their own assignments", async () => {
    await seedTestUsers(env.DB, [{ name: "Second supervisor", password: "second-password", role: "editor", canSupervise: true }]);
    const id = env.DB.seedRow("students", { name: "Second cohort thesis", current_phase: "editing" });
    const supervisorId = env.DB.appUsers.find((user) => user.name === "Second supervisor")!.id;
    env.DB.seedRow("thesis_assignments", { student_id: id, user_id: supervisorId, assignment_role: "supervisor" });
    const cookie = await loginWithPassword(fetchHandler, env, "Second supervisor", "second-password");
    const visit = (path: string) => fetchHandler(new Request(`http://localhost${path}`, { headers: { cookie } }), env);
    for (const path of ["/", "/access", "/actions/export-professor-report"]) {
      const response = await visit(path);
      expect(response.status).toBe(200);
      const content = await response.text();
      expect(content).toContain("Second cohort thesis");
      expect(content).not.toContain("Base Student");
    }
    expect((await visit("/access?studentId=1")).status).toBe(404);
    expect((await visit("/actions/export-json")).status).toBe(403);
  });

  it("shows each thesis assignment beside the degree only for users who can supervise", async () => {
    const id = env.DB.seedRow("students", { name: "Advised Student", degree_type: "msc", current_phase: "editing" });
    env.DB.seedRow("thesis_assignments", { student_id: id, user_id: 1, assignment_role: "advisor" });
    const dashboard = async (name: string, password: string) => {
      const cookie = await loginWithPassword(fetchHandler, env, name, password);
      return (await fetchHandler(new Request("http://localhost/", { headers: { cookie } }), env)).text();
    };
    const mixed = await dashboard("Advisor", "editor-password");
    expect(mixed).toMatch(/Base Student<\/a>\s*<span[^>]*>[^<]+ · Supervisor<\/span>/);
    expect(mixed).toContain("MSc · Advisor");
    const advisor = await dashboard("Professor", "readonly-password");
    expect(advisor).toContain("Base Student");
    expect(advisor).not.toMatch(/ · (Advisor|Supervisor)/);
  });

  it("lets an assigned admin correct their role from both full and inline student details", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    const visit = async (path: string) => (await fetchHandler(new Request(`http://localhost${path}`, { headers: { cookie } }), env)).text();
    expect(await visit("/partials/student/1")).toContain("Manage supervision rights");
    await seedTestUsers(env.DB, [{ name: "New lead", password: "second-password", role: "editor", canSupervise: true }]);
    const accountId = String(env.DB.appUsers.find((user) => user.name === "New lead")!.id);
    for (const path of ["/?selected=1", "/partials/student/1"]) {
      const panel = await visit(path);
      expect(panel).toMatch(/Edit details[\s\S]*Your role: Supervisor/);
      expect(panel).toContain("Change my role to advisor");
      expect(panel).toContain("New lead");
    }
    env.DB.seedRow("thesis_assignments", { student_id: 1, user_id: 1, assignment_role: "advisor" });
    expect(await visit("/?selected=1")).toContain(" · Supervisor and advisor");
    expect(await visit("/partials/student/1")).toContain("Your roles: Supervisor and advisor");
    const response = await fetchHandler(
      sameOriginRequest("http://localhost/access", {
        method: "POST",
        headers: { cookie },
        body: new URLSearchParams({ action: "correct-my-role", studentId: "1", previousLead: "1", accountId, returnTo: "/?search=Base" }),
      }),
      env,
    );
    const location = response.headers.get("location")!;
    expect(location).toContain("selected=1");
    expect(location).toContain("search=Base");
    const updated = await visit(location);
    expect(updated).toContain(" · Advisor");
    expect(updated).toContain("Your role: Advisor · Supervisor: New lead");
    expect(updated).toContain("Make me supervisor");
    expect(updated).not.toContain("Archive student");
  });

  it("shows separate active and archived student counts", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    env.DB.seedRow("students", {
      id: 2,
      name: "Archived Student",
      email: "archived@example.edu",
      degree_type: "msc",
      thesis_topic: "Archived topic",
      student_notes: null,
      start_date: "2025-01-01",
      current_phase: "submitted",
      next_meeting_at: null,
      archived_at: "2026-05-01T00:00:00.000Z",
    });
    env.DB.seedRow("thesis_assignments", { student_id: 2, user_id: 1, assignment_role: "supervisor" });

    const response = await fetchHandler(
      new Request("http://localhost/", {
        headers: { cookie },
      }),
      env,
    );

    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain("Active <span>1</span>");
    expect(body).toContain("Archived <span>1</span>");
    expect(body).not.toContain("All active and archived thesis records.");
    expect(body).not.toContain("Archived Student");

    const archivedResponse = await fetchHandler(
      new Request("http://localhost/?scope=archived&sort=archived&dir=desc", {
        headers: { cookie },
      }),
      env,
    );
    const archivedBody = await archivedResponse.text();
    expect(archivedResponse.status).toBe(200);
    expect(archivedBody).toContain("Archived students");
    expect(archivedBody).toContain("Archived Student");
    expect(archivedBody).not.toContain("Base Student");
    expect(archivedBody).not.toContain("Students tracked");

    const restoreResponse = await fetchHandler(
      sameOriginRequest("http://localhost/actions/restore-student/2", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ returnTo: "/?scope=archived&selected=2" }),
      }),
      env,
    );
    expect(restoreResponse.status).toBe(302);
    expect(restoreResponse.headers.get("location")).toBe("/?notice=Student+restored");
    expect(env.DB.students[1]?.archived_at).toBeNull();
  });

  it("renders the student partial for readonly accounts", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Professor", "readonly-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    env.DB.seedRow("meeting_logs", {
      id: 1,
      student_id: 1,
      happened_at: "2026-03-22T09:00:00.000Z",
      discussed: "Initial review",
      agreed_plan: "Write chapter 1",
      next_step_deadline: "2026-03-29",
    });
    env.DB.seedRow("student_phase_audit", {
      id: 1,
      student_id: 1,
      changed_at: "2026-03-21T12:00:00.000Z",
      from_phase: "research_plan",
      to_phase: "researching",
    });

    const response = await fetchHandler(
      new Request("http://localhost/partials/student/1", {
        headers: { cookie },
      }),
      env,
    );

    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain("Student details");
    expect(body).toContain("Read-only");
    expect(body).toContain("Base Student");
    expect(body).toContain("base@example.edu");
    expect(body).toContain("Baseline supervision topic");
    expect(body).toContain("Baseline student note");
    expect(body).toContain("2026-07-01");
    expect(body).toContain("Initial review");
    expect(body).toContain("Planning research → Researching");
    expect(body).not.toContain("Save student updates");
    expect(body).not.toContain("Delete Student");
    expect(body).not.toContain("Archive Student");
  });

  it("blocks readonly accounts from editor-only pages and mutations", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Professor", "readonly-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    const dataToolsResponse = await fetchHandler(
      new Request("http://localhost/data-tools", {
        headers: { cookie },
      }),
      env,
    );

    expect(dataToolsResponse.status).toBe(403);

    const updateResponse = await fetchHandler(
      sameOriginRequest("http://localhost/actions/update-student/1", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          name: "Readonly Attempt",
          studentEmail: "readonly@example.edu",
          degreeType: "msc",
          thesisTopic: "Should not save",
          startDate: "",
          currentPhase: "editing",
          nextMeetingAt: "",
        }),
      }),
      env,
    );

    expect(updateResponse.status).toBe(302);
    expect(updateResponse.headers.get("location")).toBe("/?selected=1&error=Read-only+access");

    const saveDashboardLaneSettingsResponse = await fetchHandler(
      sameOriginRequest("http://localhost/actions/save-dashboard-lane-settings", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          laneLabel0: "Early work",
        }),
      }),
      env,
    );

    expect(saveDashboardLaneSettingsResponse.status).toBe(403);

    const resetDashboardLaneSettingsResponse = await fetchHandler(
      sameOriginRequest("http://localhost/actions/reset-dashboard-lane-settings", {
        method: "POST",
        headers: {
          cookie,
        },
      }),
      env,
    );

    expect(resetDashboardLaneSettingsResponse.status).toBe(403);
    expect(env.DB.students[0]?.name).toBe("Base Student");
    expect(env.DB.phaseAuditEntries).toHaveLength(0);
  });

  it("still allows editor accounts with database-backed users", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/add-student", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          name: "Second Student",
          studentEmail: "second@example.edu",
          degreeType: "msc",
          thesisTopic: "Allowed change",
          studentNotes: "Created from access-control test",
          startDate: "2026-03-01",
          currentPhase: "research_plan",
          nextMeetingAt: "",
        }),
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(env.DB.students).toHaveLength(2);
    expect(env.DB.students[1]?.name).toBe("Second Student");
    expect(env.DB.students[1]?.student_notes).toBe("Created from access-control test");
    expect(env.DB.students[1]?.start_date).toBe("2026-03-01");
  });

  it("allows creating a student with only the required name field", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/add-student", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          name: "Minimal Student",
          studentEmail: "",
          degreeType: "msc",
          thesisTopic: "",
          startDate: "",
          currentPhase: "research_plan",
          nextMeetingAt: "",
        }),
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("/?selected=");
    expect(env.DB.students).toHaveLength(2);
    expect(env.DB.students[1]?.name).toBe("Minimal Student");
    expect(env.DB.students[1]?.start_date).toBeNull();
  });

  it("allows clearing a saved next meeting time from the student update form", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    await env.DB.prepare("UPDATE students SET next_meeting_at = ? WHERE id = 1").bind("2026-04-10T09:00:00.000Z").run();

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/update-student/1", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          name: "Base Student",
          studentEmail: "base@example.edu",
          degreeType: "msc",
          thesisTopic: "Baseline supervision topic",
          studentNotes: "Baseline student note",
          startDate: "2026-01-01",
          currentPhase: "researching",
          nextMeetingAt: "2026-04-10T12:00",
          clearNextMeetingAt: "yes",
        }),
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("notice=Student+updated");
    expect(env.DB.students[0]?.next_meeting_at).toBeNull();
  });

  it("can save a possible next meeting time together with a meeting log", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/add-log/1", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          returnTo: "/?selected=1",
          happenedAt: "2026-04-01T10:00",
          nextMeetingAt: "2026-04-08T12:00",
          discussed: "Reviewed current draft",
          agreedPlan: "Send revised introduction",
          nextStepDeadline: "",
        }),
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/?selected=1&notice=Log+saved");
    expect(env.DB.meetingLogs).toHaveLength(1);
    expect(env.DB.students[0]?.next_meeting_at).toBe("2026-04-08T09:00:00.000Z");
  });

  it.each([
    ["blank", ""],
    ["omitted", null],
  ] as const)("clears the saved next meeting when the follow-up time is %s", async (_submission, nextMeetingAt) => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    await env.DB.prepare("UPDATE students SET next_meeting_at = ? WHERE id = 1").bind("2026-04-10T09:00:00.000Z").run();

    const body = new URLSearchParams({
      returnTo: "/?selected=1",
      happenedAt: "2026-04-10T12:00",
      discussed: "Reviewed current draft",
      agreedPlan: "Continue revisions before scheduling the next meeting",
      nextStepDeadline: "",
    });
    if (nextMeetingAt !== null) {
      body.set("nextMeetingAt", nextMeetingAt);
    }

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/add-log/1", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body,
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/?selected=1&notice=Log+saved");
    expect(env.DB.meetingLogs).toHaveLength(1);
    expect(env.DB.students[0]?.next_meeting_at).toBeNull();
  });

  it.each([
    ["keep", "2026-04-10T09:00:00.000Z"],
    ["clear", null],
    ["set", "2026-04-08T09:00:00.000Z"],
  ] as const)("applies the explicit %s follow-up choice when saving a note", async (followUpAction, expectedMeeting) => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    await env.DB.prepare("UPDATE students SET next_meeting_at = ? WHERE id = 1").bind("2026-04-10T09:00:00.000Z").run();
    // Keep must not write back a stale meeting value after another request schedules a meeting.
    if (followUpAction === "keep") env.DB.failQueries = [/^UPDATE students SET next_meeting_at = /];
    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/add-log/1", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({
          happenedAt: "2026-04-01T10:00",
          discussed: "Reviewed draft",
          agreedPlan: "Revise introduction",
          followUpAction,
          ...(followUpAction === "set" ? { nextMeetingAt: "2026-04-08T12:00" } : {}),
        }),
      }),
      env,
    );
    expect(response.headers.get("location")).toContain("notice=Log+saved");
    expect(env.DB.meetingLogs).toHaveLength(1);
    expect(env.DB.students[0].next_meeting_at).toBe(expectedMeeting);
  });

  it.each([
    { happenedAt: "2026-04-01T10:00", expected: "2026-04-08T07:00:00.000Z" },
    { happenedAt: "2026-10-23T14:00", expected: "2026-10-30T12:00:00.000Z" },
    { happenedAt: "2027-03-26T14:00", expected: "2027-04-02T11:00:00.000Z" },
  ])("books the note's local time one week later for $happenedAt", async ({ happenedAt, expected }) => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    await env.DB.prepare("UPDATE students SET next_meeting_at = ? WHERE id = 1").bind(null).run();
    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/add-log/1", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({
          happenedAt,
          discussed: "Reviewed draft",
          agreedPlan: "Revise introduction",
          followUpAction: "next-week",
        }),
      }),
      env,
    );
    expect(response.headers.get("location")).toContain("notice=Log+saved");
    expect(env.DB.meetingLogs).toHaveLength(1);
    expect(env.DB.students[0].next_meeting_at).toBe(expected);
  });

  it("does not save a next-week follow-up at a nonexistent local clock-change time", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/add-log/1", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({
          happenedAt: "2027-03-21T03:30",
          discussed: "Reviewed draft",
          agreedPlan: "Revise",
          followUpAction: "next-week",
        }),
      }),
      env,
    );
    expect(response.headers.get("location")).toContain("error=");
    expect(env.DB.meetingLogs).toHaveLength(0);
  });

  it.each([
    { followUpAction: "set", nextMeetingAt: "" },
    { followUpAction: "unexpected", nextMeetingAt: "2026-04-08T12:00" },
    { followUpAction: "set", nextMeetingAt: "invalid" },
  ])("rejects invalid follow-up choices without saving a note: %j", async (followUp) => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/add-log/1", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({
          happenedAt: "2026-04-01T10:00",
          discussed: "Reviewed draft",
          agreedPlan: "Revise introduction",
          ...followUp,
        }),
      }),
      env,
    );
    expect(response.headers.get("location")).toContain("error=Invalid+log+input");
    expect(env.DB.meetingLogs).toHaveLength(0);
  });

  it("returns user-facing errors when dashboard mutations fail", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    env.DB.failQueries.push(/^INSERT INTO students/);
    const addStudentResponse = await fetchHandler(
      sameOriginRequest("http://localhost/actions/add-student", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          name: "Broken Student",
          studentEmail: "broken@example.edu",
          degreeType: "msc",
          thesisTopic: "Will not save",
          studentNotes: "Should fail cleanly",
          startDate: "2026-03-01",
          currentPhase: "research_plan",
          nextMeetingAt: "",
        }),
      }),
      env,
    );
    expect(addStudentResponse.status).toBe(302);
    expect(addStudentResponse.headers.get("location")).toBe("/students/new?error=Failed+to+save+student");
    expect(env.DB.students).toHaveLength(1);

    env.DB.failQueries = [/^INSERT INTO meeting_logs/];
    const addLogResponse = await fetchHandler(
      sameOriginRequest("http://localhost/actions/add-log/1", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          returnTo: "/?selected=1",
          happenedAt: "",
          discussed: "Review progress",
          agreedPlan: "Finish chapter 2",
          nextStepDeadline: "",
        }),
      }),
      env,
    );
    expect(addLogResponse.status).toBe(302);
    expect(addLogResponse.headers.get("location")).toBe("/?selected=1&error=Failed+to+save+log");
    expect(env.DB.meetingLogs).toHaveLength(0);
    expect(env.DB.students[0]?.next_meeting_at).toBeNull();

    env.DB.failQueries = [/^UPDATE students SET next_meeting_at = /];
    const addLogWithMeetingUpdateResponse = await fetchHandler(
      sameOriginRequest("http://localhost/actions/add-log/1", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          returnTo: "/?selected=1",
          happenedAt: "",
          nextMeetingAt: "2026-04-08T12:00",
          discussed: "Review progress",
          agreedPlan: "Finish chapter 2",
          nextStepDeadline: "",
        }),
      }),
      env,
    );
    expect(addLogWithMeetingUpdateResponse.status).toBe(302);
    expect(addLogWithMeetingUpdateResponse.headers.get("location")).toBe("/?selected=1&error=Failed+to+save+log");
    expect(env.DB.meetingLogs).toHaveLength(0);
    expect(env.DB.students[0]?.next_meeting_at).toBeNull();

    env.DB.failQueries = [/^UPDATE students SET archived_at = /];
    const archiveResponse = await fetchHandler(
      sameOriginRequest("http://localhost/actions/archive-student/1", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams(),
      }),
      env,
    );
    expect(archiveResponse.status).toBe(302);
    expect(archiveResponse.headers.get("location")).toBe("/?error=Failed+to+archive+student");
    expect(env.DB.students[0]?.archived_at).toBeNull();

    env.DB.failQueries = [];
  });

  it("throttles repeated failures without allowing an attacker to block valid credentials", async () => {
    const loginHeaders = {
      "cf-connecting-ip": "203.0.113.10",
      "content-type": "application/x-www-form-urlencoded",
    };

    for (let attemptIndex = 0; attemptIndex < 4; attemptIndex += 1) {
      const failedResponse = await fetchHandler(
        sameOriginRequest("https://tracker.example.com/login", {
          method: "POST",
          headers: loginHeaders,
          body: new URLSearchParams({
            name: "Advisor",
            password: "wrong-password",
          }),
        }),
        env,
      );

      expect(failedResponse.status).toBe(302);
      expect(failedResponse.headers.get("location")).toBe("/login?error=1");
    }

    const lockoutResponse = await fetchHandler(
      sameOriginRequest("https://tracker.example.com/login", {
        method: "POST",
        headers: loginHeaders,
        body: new URLSearchParams({
          name: "Advisor",
          password: "wrong-password",
        }),
      }),
      env,
    );

    expect(lockoutResponse.status).toBe(302);
    expect(lockoutResponse.headers.get("location")).toBe("/login?error=rate_limit");
    const accountAttempt = env.DB.loginAttempts.find((attempt) => attempt.attempt_key.startsWith("account:"));
    const clientAttempt = env.DB.loginAttempts.find((attempt) => attempt.attempt_key.startsWith("client:"));
    expect(accountAttempt?.failure_count).toBe(5);
    expect(accountAttempt?.locked_until).toBeTruthy();
    expect(accountAttempt?.attempt_key).toMatch(/^account:[A-Za-z0-9_-]{43}$/);
    expect(accountAttempt?.attempt_key).not.toContain("Advisor");
    expect(accountAttempt?.attempt_key).not.toContain(":1");
    expect(clientAttempt?.failure_count).toBe(5);
    expect(clientAttempt?.locked_until).toBeNull();
    expect(clientAttempt?.attempt_key).not.toContain("203.0.113.10");

    const validLoginResponse = await fetchHandler(
      sameOriginRequest("https://tracker.example.com/login", {
        method: "POST",
        headers: loginHeaders,
        body: new URLSearchParams({
          name: "Advisor",
          password: "editor-password",
        }),
      }),
      env,
    );

    expect(validLoginResponse.status).toBe(302);
    expect(validLoginResponse.headers.get("location")).toBe("/");
    expect(validLoginResponse.headers.get("set-cookie")).toContain("thesis_session=");
    expect(env.DB.loginAttempts).toHaveLength(1);
    expect(env.DB.loginAttempts[0]?.attempt_key).toMatch(/^client:/);
  });

  it("returns the same failure sequence for known and unknown account names", async () => {
    const attemptLocations = async (name: string): Promise<Array<string | null>> => {
      const locations: Array<string | null> = [];
      for (let attemptIndex = 0; attemptIndex < 5; attemptIndex += 1) {
        const response = await fetchHandler(
          sameOriginRequest("https://tracker.example.com/login", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ name, password: "wrong-password" }),
          }),
          env,
        );
        locations.push(response.headers.get("location"));
      }
      return locations;
    };

    const knownSequence = await attemptLocations("Advisor");
    const unknownSequence = await attemptLocations("Unknown account");

    expect(knownSequence).toEqual(["/login?error=1", "/login?error=1", "/login?error=1", "/login?error=1", "/login?error=rate_limit"]);
    expect(unknownSequence).toEqual(knownSequence);
    const accountKeys = env.DB.loginAttempts
      .filter((attempt) => attempt.attempt_key.startsWith("account:"))
      .map((attempt) => attempt.attempt_key);
    expect(accountKeys).toHaveLength(2);
    expect(accountKeys.every((key) => /^account:[A-Za-z0-9_-]{43}$/.test(key))).toBe(true);
    expect(accountKeys.join(" ")).not.toContain("Advisor");
    expect(accountKeys.join(" ")).not.toContain("Unknown account");
  });

  it("requires password verification for localhost requests", async () => {
    const loginPageResponse = await fetchHandler(new Request("http://localhost/login"), env);
    const loginPageBody = await loginPageResponse.text();

    expect(loginPageResponse.status).toBe(200);
    expect(loginPageBody).toContain("Sign in");
    expect(loginPageBody).toContain('name="password"');

    const missingPasswordResponse = await fetchHandler(
      sameOriginRequest("http://localhost/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "Advisor",
        }),
      }),
      env,
    );

    expect(missingPasswordResponse.status).toBe(302);
    expect(missingPasswordResponse.headers.get("location")).toBe("/login?error=1");
    expect(missingPasswordResponse.headers.get("set-cookie")).toBeNull();
    expect(env.DB.loginAttempts).toHaveLength(2);

    const validPasswordResponse = await fetchHandler(
      sameOriginRequest("http://localhost/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "Advisor",
          password: "editor-password",
        }),
      }),
      env,
    );

    expect(validPasswordResponse.status).toBe(302);
    expect(validPasswordResponse.headers.get("location")).toBe("/");
    expect(validPasswordResponse.headers.get("set-cookie")).toContain("thesis_session=");
    expect(env.DB.loginAttempts).toHaveLength(1);
    expect(env.DB.loginAttempts[0]?.attempt_key).toMatch(/^client:/);
  });

  it("fails closed without strong independent runtime secrets", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await fetchHandler(new Request("https://tracker.example.com/login"), {
      ...env,
      SESSION_SECRET: "short",
      APP_ENCRYPTION_SECRET: "short",
    });

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Security configuration is invalid.");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000");
    expect(consoleError).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "application_error",
        event: "configuration.security_invalid",
        error_message: expect.stringContaining("SESSION_SECRET"),
      }),
    );
  });

  it("returns and logs a production incident reference for unhandled errors", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    env.DB.withSession = () => {
      throw new Error("Sensitive internal failure");
    };

    const response = await fetchHandler(
      new Request("https://tracker.example.com/", {
        headers: { "cf-ray": "abc123-HEL" },
      }),
      env,
    );

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Internal server error\nReference: abc123-HEL");
    expect(response.headers.get("x-incident-id")).toBe("abc123-HEL");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(consoleError).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "application_error",
        event: "request.unhandled",
        incident_id: "abc123-HEL",
        ray_id: "abc123-HEL",
        method: "GET",
        path: "/",
        error_message: "Sensitive internal failure",
      }),
    );
  });

  it("rejects oversized login requests before password verification", async () => {
    const response = await fetchHandler(
      sameOriginRequest("https://tracker.example.com/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "Advisor",
          password: "x".repeat(17 * 1024),
        }),
      }),
      env,
    );

    expect(response.status).toBe(413);
    expect(await response.text()).toBe("Request body too large");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000");
    expect(env.DB.loginAttempts).toHaveLength(0);
  });

  it("does not lock out a different user before the shared client limit is reached", async () => {
    const loginHeaders = {
      "cf-connecting-ip": "203.0.113.10",
      "content-type": "application/x-www-form-urlencoded",
    };

    for (let attemptIndex = 0; attemptIndex < 5; attemptIndex += 1) {
      const failedResponse = await fetchHandler(
        sameOriginRequest("https://tracker.example.com/login", {
          method: "POST",
          headers: loginHeaders,
          body: new URLSearchParams({
            name: "Advisor",
            password: "wrong-password",
          }),
        }),
        env,
      );

      expect(failedResponse.status).toBe(302);
    }

    expect(env.DB.loginAttempts).toHaveLength(2);
    expect(env.DB.loginAttempts.some((attempt) => attempt.attempt_key.startsWith("account:"))).toBe(true);
    expect(env.DB.loginAttempts.some((attempt) => attempt.attempt_key.startsWith("client:"))).toBe(true);

    const differentUserResponse = await fetchHandler(
      sameOriginRequest("https://tracker.example.com/login", {
        method: "POST",
        headers: loginHeaders,
        body: new URLSearchParams({
          name: "Professor",
          password: "readonly-password",
        }),
      }),
      env,
    );

    expect(differentUserResponse.status).toBe(302);
    expect(differentUserResponse.headers.get("location")).toBe("/");
    expect(differentUserResponse.headers.get("set-cookie")).toContain("thesis_session=");
    expect(env.DB.loginAttempts).toHaveLength(2);
  });

  it("keeps a client throttle after valid login and ignores forwarded-header spoofing", async () => {
    let finalResponse: Response | null = null;
    for (let attemptIndex = 0; attemptIndex < 20; attemptIndex += 1) {
      finalResponse = await fetchHandler(
        sameOriginRequest("https://tracker.example.com/login", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "x-forwarded-for": `203.0.113.${attemptIndex + 1}`,
            "cf-connecting-ip": `198.51.100.${attemptIndex + 1}`,
          },
          body: new URLSearchParams({
            name: `Unknown user ${attemptIndex}`,
            password: "wrong-password",
          }),
        }),
        env,
      );
    }

    expect(finalResponse?.headers.get("location")).toBe("/login?error=rate_limit");
    const clientAttempt = env.DB.loginAttempts.find((attempt) => attempt.attempt_key.startsWith("client:"));
    const accountAttempts = env.DB.loginAttempts.filter((attempt) => attempt.attempt_key.startsWith("account:"));
    expect(clientAttempt?.failure_count).toBe(20);
    expect(clientAttempt?.locked_until).toBeTruthy();
    expect(accountAttempts).toHaveLength(20);
    expect(accountAttempts.every((attempt) => attempt.failure_count === 1 && attempt.locked_until === null)).toBe(true);

    const validLoginResponse = await fetchHandler(
      sameOriginRequest("https://tracker.example.com/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ name: "Advisor", password: "editor-password" }),
      }),
      env,
    );
    expect(validLoginResponse.headers.get("location")).toBe("/");
    expect(validLoginResponse.headers.get("set-cookie")).toContain("thesis_session=");
    expect(clientAttempt?.locked_until).toBeTruthy();

    const nextInvalidResponse = await fetchHandler(
      sameOriginRequest("https://tracker.example.com/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ name: "Advisor", password: "wrong-password" }),
      }),
      env,
    );
    expect(nextInvalidResponse.headers.get("location")).toBe("/login?error=rate_limit");
  });

  it("locks an account after failures from different trusted client addresses", async () => {
    for (let attemptIndex = 0; attemptIndex < 5; attemptIndex += 1) {
      const request = sameOriginRequest("https://tracker.example.com/login", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": `203.0.113.${attemptIndex + 1}`,
        },
        body: new URLSearchParams({ name: "Advisor", password: "wrong-password" }),
      });
      Object.defineProperty(request, "cf", { value: { colo: "HEL" } });
      const response = await fetchHandler(request, env);
      expect(response.status).toBe(302);
    }

    const accountAttempt = env.DB.loginAttempts.find((attempt) => attempt.attempt_key.startsWith("account:"));
    const clientAttempts = env.DB.loginAttempts.filter((attempt) => attempt.attempt_key.startsWith("client:"));
    expect(accountAttempt?.failure_count).toBe(5);
    expect(accountAttempt?.locked_until).toBeTruthy();
    expect(clientAttempts).toHaveLength(5);
  });

  it("clears the session and D1 bookmark cookies on logout", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/logout", {
        method: "POST",
        headers: {
          cookie: `${cookie}; thesis_d1_bookmark=bookmark-value`,
        },
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/login");

    const setCookies = response.headers.getSetCookie();
    expect(setCookies).toHaveLength(2);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(
      setCookies.some(
        (value) =>
          value.includes("thesis_session=") && value.includes("Expires=Thu, 01 Jan 1970 00:00:00 GMT") && value.includes("Max-Age=0"),
      ),
    ).toBe(true);
    expect(
      setCookies.some(
        (value) =>
          value.includes("thesis_d1_bookmark=") && value.includes("Expires=Thu, 01 Jan 1970 00:00:00 GMT") && value.includes("Max-Age=0"),
      ),
    ).toBe(true);

    expect(env.DB.appUsers.find((user) => user.name === "Advisor")?.session_version).toBe(2);
    const replayResponse = await fetchHandler(
      new Request("http://localhost/", {
        headers: { cookie },
      }),
      env,
    );
    expect(replayResponse.status).toBe(302);
    expect(replayResponse.headers.get("location")).toBe("/login");
  });

  it("resolves the current role and account existence from D1 for every request", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    const advisor = env.DB.appUsers.find((user) => user.name === "Advisor")!;
    await env.DB.prepare("DELETE FROM thesis_assignments WHERE user_id = ?").bind(advisor.id).run();
    await env.DB.prepare("UPDATE app_users SET is_admin = 0, can_supervise = 0, role = 'readonly' WHERE id = ?").bind(advisor.id).run();

    const roleChangedResponse = await fetchHandler(new Request("http://localhost/data-tools", { headers: { cookie } }), env);
    expect(roleChangedResponse.status).toBe(403);

    await env.DB.prepare("DELETE FROM app_users WHERE id = ?").bind(advisor.id).run();
    const deletedAccountResponse = await fetchHandler(new Request("http://localhost/", { headers: { cookie } }), env);
    expect(deletedAccountResponse.status).toBe(302);
    expect(deletedAccountResponse.headers.get("location")).toBe("/login");
  });

  it("shows the style guide only on local development hosts", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "editor-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    const localDashboardResponse = await fetchHandler(
      new Request("http://localhost/", {
        headers: { cookie },
      }),
      env,
    );

    const localDashboardBody = await localDashboardResponse.text();
    expect(localDashboardResponse.status).toBe(200);
    expect(localDashboardBody).toContain("Style guide");

    const remoteDashboardResponse = await fetchHandler(
      new Request("https://tracker.example.com/", {
        headers: { cookie },
      }),
      env,
    );

    const remoteDashboardBody = await remoteDashboardResponse.text();
    expect(remoteDashboardResponse.status).toBe(200);
    expect(remoteDashboardBody).not.toContain("Style guide");
    expect(remoteDashboardBody).toContain("Data tools");
    expect(remoteDashboardBody).toContain("Agent access");

    const remoteStyleGuideResponse = await fetchHandler(
      new Request("https://tracker.example.com/style-guide", {
        headers: { cookie },
      }),
      env,
    );

    expect(remoteStyleGuideResponse.status).toBe(404);
  });

  it.each([
    {
      label: "a noncurrent PBKDF2 work factor",
      passwordHash: `pbkdf2_sha256$210000$${Buffer.alloc(16).toString("base64")}$${Buffer.alloc(32).toString("base64")}`,
      logsResetRequirement: true,
    },
    { label: "a malformed password hash", passwordHash: "not-a-password-hash", logsResetRequirement: false },
  ])("returns a generic failure for an account with $label", async ({ passwordHash, logsResetRequirement }) => {
    env = {
      DB: new MockD1Database(),
      SESSION_SECRET: "test-session-secret-with-at-least-32-bytes",
      APP_ENCRYPTION_SECRET: "test-app-encryption-secret-with-32-bytes",
    };
    env.DB.seedRow("app_users", {
      name: "Advisor",
      password_hash: passwordHash,
      role: "editor",
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await fetchHandler(
      sameOriginRequest("https://tracker.example.com/login", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          name: "Advisor",
          password: "any-password",
        }),
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/login?error=1");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(env.DB.loginAttempts.map((attempt) => attempt.attempt_key).sort()).toEqual([
      expect.stringMatching(/^account:[A-Za-z0-9_-]{43}$/),
      expect.stringMatching(/^client:[A-Za-z0-9_-]{43}$/),
    ]);
    expect(consoleError).toHaveBeenCalledTimes(logsResetRequirement ? 1 : 0);
    if (logsResetRequirement) {
      expect(consoleError).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "application_error",
          event: "auth.password_hash_upgrade_required",
          user_id: 1,
        }),
      );
    }
  });
});
