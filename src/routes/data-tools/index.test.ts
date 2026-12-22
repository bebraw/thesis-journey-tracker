import { beforeEach, describe, expect, it, vi } from "vitest";
import { loginWithPassword, seedTestUsers } from "../../../tests/helpers/auth";
import { MockD1Database } from "../../../tests/helpers/mock-d1";
import { sameOriginRequest } from "../../../tests/helpers/request";

vi.mock("../../../.generated/styles.css", () => ({ default: "" }));
vi.mock("../../favicon.ico", () => ({ default: new ArrayBuffer(0) }));

const admin = { id: 1, name: "Advisor", role: "editor" as const, isAdmin: true, canSupervise: true, sessionVersion: 1 };

type WorkerFetch = (typeof import("../../worker"))["default"]["fetch"];

describe("data import and export", () => {
  let env: { DB: MockD1Database; SESSION_SECRET: string; APP_ENCRYPTION_SECRET: string; REPLACE_IMPORT_ENABLED?: string };
  let fetchHandler: WorkerFetch;

  beforeEach(async () => {
    vi.resetModules();
    const workerModule = await import("../../worker");
    fetchHandler = workerModule.default.fetch;
    env = {
      DB: new MockD1Database(),
      SESSION_SECRET: "test-session-secret-with-at-least-32-bytes",
      APP_ENCRYPTION_SECRET: "test-app-encryption-secret-with-32-bytes",
    };
    await seedTestUsers(env.DB, [
      { name: "Advisor", password: "test-password", role: "editor", isAdmin: true, canSupervise: true, assignment: "supervisor" },
    ]);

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
  });

  it("removes calendar setup and scheduling while keeping data tools available", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");

    for (const path of ["/", "/data-tools"]) {
      const response = await fetchHandler(new Request(`http://localhost${path}`, { headers: { cookie } }), env);
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(body).not.toContain('href="/schedule');
      expect(body).not.toContain("Google Calendar");
      expect(body).toContain('href="/agent-access"');
      if (path === "/data-tools") {
        expect(body).toContain("Dashboard Lane Layout");
        expect(body).toContain("/actions/export-json");
        expect(body).toContain("/actions/import-json");
      }
    }

    for (const path of [
      "/schedule",
      "/actions/schedule-meeting",
      "/actions/save-google-calendar-settings",
      "/actions/save-google-calendar-ical-settings",
      "/actions/clear-google-calendar-settings",
      "/actions/clear-google-calendar-oauth-settings",
      "/actions/clear-google-calendar-ical-settings",
    ]) {
      const response = await fetchHandler(
        sameOriginRequest(`http://localhost${path}`, { method: path === "/schedule" ? "GET" : "POST", headers: { cookie } }),
        env,
      );
      expect(response.status, path).toBe(404);
    }
    expect(env.DB.appSecrets).toHaveLength(0);
  });

  it("exports the current dataset as a JSON attachment", async () => {
    await env.DB.prepare("UPDATE students SET archived_at = ? WHERE id = 1").bind("2026-03-24T10:00:00.000Z").run();

    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    const response = await fetchHandler(
      new Request("http://localhost/actions/export-json", {
        headers: { cookie },
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("content-disposition")).toContain("attachment;");

    const body = JSON.parse(await response.text()) as {
      app: string;
      schemaVersion: number;
      installationId: string;
      students: Array<{
        name: string;
        archivedAt?: string | null;
        studentNotes?: string | null;
        logs: Array<{ discussed: string }>;
        phaseAudit: Array<{ fromPhase: string; toPhase: string }>;
      }>;
    };

    expect(body.app).toBe("thesis-journey-tracker");
    expect(body.schemaVersion).toBe(3);
    expect(body.installationId).toMatch(/^[a-f0-9]{32}$/);
    expect(body.students).toHaveLength(1);
    expect(body.students[0]?.name).toBe("Base Student");
    expect(body.students[0]?.archivedAt).toBe("2026-03-24T10:00:00.000Z");
    expect(body.students[0]?.studentNotes).toBe("Baseline student note");
    expect(body.students[0]?.logs[0]?.discussed).toBe("Initial review");
    expect(body.students[0]?.phaseAudit[0]?.fromPhase).toBe("research_plan");
    expect(body.students[0]?.phaseAudit[0]?.toPhase).toBe("researching");
  });

  it("requires an exact account identity and restores team memberships without changing account permissions", async () => {
    const { handleExportJson, handleImportJson } = await import("./transfer");
    const advisorId = env.DB.seedRow("app_users", { name: "Reader", role: "readonly", password_hash: "source" });
    env.DB.seedRow("thesis_assignments", { student_id: 1, user_id: 1, assignment_role: "advisor" });
    env.DB.seedRow("thesis_assignments", { student_id: 1, user_id: advisorId, assignment_role: "advisor" });
    const exported = await (await handleExportJson(env)).text();
    const target = { ...env, DB: new MockD1Database(), REPLACE_IMPORT_ENABLED: "1" };
    // A full D1 recovery preserves the original installation identity.
    target.DB.sqlite.prepare("UPDATE backup_installation SET installation_id = ?").run(JSON.parse(exported).installationId);
    target.DB.seedRow("app_users", { id: 1, name: "Advisor", role: "editor", password_hash: "target", is_admin: 1, can_supervise: 1 });
    const restore = async () => {
      const form = new FormData();
      form.set("importFile", new File([exported], "v3.json"));
      form.set("mode", "replace");
      form.set("confirmReplace", "yes");
      return handleImportJson(new Request("http://localhost/actions/import-json", { method: "POST", body: form }), target, admin);
    };
    const denied = await restore();
    expect(denied.headers.get("location")).toContain("unavailable%20advisor");
    expect(target.DB.students[0]?.name).toBe("Base Student");
    expect(target.DB.meetingLogs).toEqual([]);

    target.DB.seedRow("app_users", { id: 72, name: "Reader", role: "readonly", password_hash: "other" });
    expect((await restore()).headers.get("location")).toContain("unavailable%20advisor");
    target.DB.sqlite.exec("DELETE FROM app_users WHERE id = 72");
    target.DB.seedRow("app_users", { id: advisorId, name: "Different", role: "readonly", password_hash: "other" });
    expect((await restore()).headers.get("location")).toContain("unavailable%20advisor");
    target.DB.sqlite.exec("UPDATE app_users SET name = 'Reader' WHERE name = 'Different'");
    expect((await restore()).headers.get("location")).toContain("unavailable%20advisor");

    target.DB.sqlite.exec("DELETE FROM app_users WHERE name = 'Reader'");
    target.DB.seedRow("app_users", { id: advisorId, name: "Reader", role: "readonly", password_hash: "original" });
    // The first, case-only rename must preserve the exact historical backup name.
    const rename = target.DB.sqlite.prepare("UPDATE app_users SET name = ? WHERE id = ?");
    rename.run("reader", advisorId);
    rename.run("Senior reader", advisorId);
    target.DB.seedRow("app_users", { id: 72, name: "Reader", role: "readonly", password_hash: "later" });
    expect((await restore()).headers.get("location")).toContain("/data-tools?notice=");
    expect(
      target.DB.sqlite.prepare("SELECT student_id,user_id,assignment_role FROM thesis_assignments ORDER BY user_id,assignment_role").all(),
    ).toEqual([
      { student_id: 2, user_id: 1, assignment_role: "advisor" },
      { student_id: 2, user_id: 1, assignment_role: "supervisor" },
      { student_id: 2, user_id: advisorId, assignment_role: "advisor" },
    ]);
    expect(
      target.DB.appUsers.map(({ role, is_admin, can_supervise, password_hash }) => [role, is_admin, can_supervise, password_hash]),
    ).toEqual([
      ["editor", 1, 1, "target"],
      ["readonly", 0, 0, "original"],
      ["readonly", 0, 0, "later"],
    ]);
    expect(target.DB.meetingLogs).toHaveLength(1);
    expect(target.DB.phaseAuditEntries).toHaveLength(1);
    const nextExport = (await (await handleExportJson(target)).json()) as { students: unknown[] };
    expect(nextExport.students).toEqual(JSON.parse(exported).students);
  });

  it.each([2, 3])("requires explicit local account choices for a version %i backup without shared provenance", async (version) => {
    const source = { ...env, DB: new MockD1Database() };
    source.DB.seedRow("app_users", { id: 1, name: "Advisor", role: "editor", can_supervise: 1, password_hash: "other" });
    source.DB.seedRow("app_users", { id: 2, name: "Reader", role: "readonly", password_hash: "source" });
    source.DB.seedRow("thesis_assignments", { student_id: 1, user_id: 1, assignment_role: "supervisor" });
    source.DB.seedRow("thesis_assignments", { student_id: 1, user_id: 2, assignment_role: "advisor" });
    const { handleExportJson } = await import("./transfer");
    const json = (await (await handleExportJson(source)).json()) as Record<string, unknown>;
    json.schemaVersion = version;
    if (version === 2) delete json.installationId;
    const input = JSON.stringify(json);
    env.DB.seedRow("app_users", { id: 3, name: "Local lead", role: "readonly", can_supervise: 1, password_hash: "local" });
    env.DB.seedRow("app_users", { id: 4, name: "Local reader", role: "readonly", password_hash: "local" });
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    const upload = async (content: string, choices: Record<string, string> = {}) => {
      const form = new FormData();
      form.set("importFile", new File([content], "cohort.json"));
      for (const [key, value] of Object.entries(choices)) form.set(key, value);
      return fetchHandler(
        sameOriginRequest("http://localhost/actions/import-json", { method: "POST", headers: { cookie }, body: form }),
        env,
      );
    };
    const review = await upload(input);
    expect(review.status).toBe(200);
    const conflicting = JSON.parse(input);
    const second = structuredClone(conflicting.students[0]);
    second.assignments[0].name = "Different person";
    conflicting.students.push(second);
    expect((await upload(JSON.stringify(conflicting))).headers.get("location")).toContain("different%20names%20for%20the%20same%20account");
    const html = await review.text();
    expect(html).toContain("Match backup accounts");
    expect(html).toContain("Advisor (backup ID 1, supervisor)");
    expect(html).toContain("Reader (backup ID 2, advisor)");
    expect(html).not.toContain("Baseline student note");
    const mappingDigest = html.match(/name="mappingDigest" value="([a-f0-9]{64})"/)?.[1];
    expect(mappingDigest).toBeTruthy();
    const mapping = { mappingDigest: mappingDigest!, "map-1": "3", "map-2": "4" };
    const changed = await upload(input + "\n", mapping);
    expect(changed.headers.get("location")).toContain("selected%20file%20changed");
    expect(await (await upload(input, { ...mapping, "map-1": "4" })).text()).toContain("Choose an eligible local account");
    expect(env.DB.students).toHaveLength(1);
    const imported = await upload(input, mapping);
    expect(imported.headers.get("location")).toContain("/data-tools?notice=");
    expect(
      env.DB.sqlite.prepare("SELECT user_id, assignment_role FROM thesis_assignments WHERE student_id = 2 ORDER BY user_id").all(),
    ).toEqual([
      { user_id: 3, assignment_role: "supervisor" },
      { user_id: 4, assignment_role: "advisor" },
    ]);
  });

  it("rolls replacement back if the account identity changes after import validation", async () => {
    const { handleExportJson, handleImportJson } = await import("./transfer");
    const backup = await (await handleExportJson(env)).text();
    env.REPLACE_IMPORT_ENABLED = "1";
    // Simulate a mismatched account in the write transaction, after the preflight read.
    env.DB.sqlite.exec(`
      CREATE TEMP TRIGGER simulate_account_replacement AFTER DELETE ON students BEGIN
        DELETE FROM app_users WHERE id = 1;
        INSERT INTO app_users (id,name,role,can_supervise,password_hash) VALUES (1,'Another person','editor',1,'other');
        UPDATE app_users SET name = 'Advisor' WHERE id = 1;
      END;
    `);
    const form = new FormData();
    form.set("importFile", new File([backup], "v3.json"));
    form.set("mode", "replace");
    form.set("confirmReplace", "yes");
    env.DB.calls.length = 0;
    const response = await handleImportJson(
      new Request("http://localhost/actions/import-json", { method: "POST", body: form }),
      env,
      admin,
    );
    expect(response.headers.get("location")).toContain("Replacement%20import%20failed");
    expect(env.DB.calls.some(({ method, query }) => method === "run" && query.includes("INSERT INTO thesis_assignments"))).toBe(true);
    expect(env.DB.appUsers[0]?.is_admin).toBe(1);
    expect(env.DB.meetingLogs).toHaveLength(1);
    expect(env.DB.sqlite.prepare("SELECT user_id FROM thesis_assignments").all()).toEqual([{ user_id: 1 }]);
  });

  it("requires an eligible supervisor for a nonempty legacy backup", async () => {
    const { handleImportJson } = await import("./transfer");
    const backup = {
      app: "thesis-journey-tracker",
      schemaVersion: 1,
      students: [{ name: "Legacy", degreeType: "msc", currentPhase: "researching" }],
    };
    env.DB.sqlite.exec("UPDATE app_users SET name = 'New lead login' WHERE id = 1");
    for (const name of ["", "Missing"]) {
      const form = new FormData();
      form.set("importFile", new File([JSON.stringify(backup)], "v1.json"));
      form.set("legacySupervisor", name);
      const response = await handleImportJson(
        new Request("http://localhost/actions/import-json", { method: "POST", body: form }),
        env,
        admin,
      );
      expect(response.headers.get("location")).toContain("/data-tools?error=");
      expect(env.DB.students).toHaveLength(1);
    }
    const form = new FormData();
    form.set("importFile", new File([JSON.stringify(backup)], "v1.json"));
    form.set("legacySupervisor", "1");
    const response = await handleImportJson(
      new Request("http://localhost/actions/import-json", { method: "POST", body: form }),
      env,
      admin,
    );
    expect(response.headers.get("location")).toContain("/data-tools?notice=");
    expect(
      env.DB.sqlite.prepare("SELECT user_id FROM thesis_assignments WHERE student_id=2 AND assignment_role='supervisor'").get(),
    ).toEqual({ user_id: 1 });
  });

  it("exports a professor-friendly markdown status report for the supervisor's visible theses", async () => {
    env.DB.seedRow("students", { name: "Another cohort", current_phase: "researching" });
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    const response = await fetchHandler(
      new Request("http://localhost/actions/export-professor-report", {
        headers: { cookie },
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/markdown");
    expect(response.headers.get("content-disposition")).toContain("thesis-journey-status-report-");

    const body = await response.text();
    expect(body).toContain("# Thesis Supervision Status Report");
    expect(body).toContain("## Summary");
    expect(body).toContain("## Student Updates");
    expect(body).toContain("Base Student (MSc)");
    expect(body).not.toContain("Another cohort");
    expect(body).toContain('agreed next step "Write chapter 1"');
  });

  it("records a phase audit entry when a student's phase changes", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/update-student/1", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          name: "Base Student",
          email: "base@example.edu",
          degreeType: "msc",
          thesisTopic: "Baseline supervision topic",
          studentNotes: "Updated student note",
          startDate: "",
          currentPhase: "editing",
          nextMeetingAt: "",
        }),
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(env.DB.phaseAuditEntries).toHaveLength(2);
    expect(env.DB.phaseAuditEntries[1]?.from_phase).toBe("researching");
    expect(env.DB.phaseAuditEntries[1]?.to_phase).toBe("editing");
  });

  it("can save an app-level dashboard lane layout and render it on the dashboard", async () => {
    env.DB.seedRow("students", {
      id: 2,
      name: "Editing Student",
      email: "editing@example.edu",
      degree_type: "msc",
      thesis_topic: "Late-stage draft",
      student_notes: "Needs review",
      start_date: "2026-02-15",
      current_phase: "editing",
      next_meeting_at: null,
      archived_at: null,
    });
    env.DB.seedRow("thesis_assignments", { student_id: 2, user_id: 1, assignment_role: "supervisor" });
    env.DB.seedRow("students", {
      id: 3,
      name: "No Start Student",
      email: "nostart@example.edu",
      degree_type: "bsc",
      thesis_topic: "Undefined timing",
      student_notes: "Needs a start date",
      start_date: null,
      current_phase: "research_plan",
      next_meeting_at: null,
      archived_at: null,
    });
    env.DB.seedRow("thesis_assignments", { student_id: 3, user_id: 1, assignment_role: "supervisor" });

    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    const saveResponse = await fetchHandler(
      sameOriginRequest("http://localhost/actions/save-dashboard-lane-settings", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams([
          ["laneLabel0", "Early work"],
          ["laneLabel2", "Writing"],
        ]),
      }),
      env,
    );

    expect(saveResponse.status).toBe(302);
    expect(saveResponse.headers.get("location")).toBe("/data-tools?notice=Dashboard+lane+settings+saved");
    expect(env.DB.appSecrets).toHaveLength(1);

    const dataToolsResponse = await fetchHandler(
      new Request("http://localhost/data-tools", {
        headers: { cookie },
      }),
      env,
    );

    const dataToolsBody = await dataToolsResponse.text();
    expect(dataToolsResponse.status).toBe(200);
    expect(dataToolsBody).toContain("Dashboard Lane Layout");
    expect(dataToolsBody).toContain("Current layout: saved custom app lanes.");
    expect(dataToolsBody).toContain("Planning research -&gt; Early work");
    expect(dataToolsBody).toContain("Editing -&gt; Writing");

    const listDashboardResponse = await fetchHandler(
      new Request("http://localhost/", {
        headers: { cookie },
      }),
      env,
    );

    const listDashboardBody = await listDashboardResponse.text();
    expect(listDashboardResponse.status).toBe(200);
    expect(listDashboardBody).toContain(">Writing</td>");
    expect(listDashboardBody).toContain(">Early work</option>");
    expect(listDashboardBody).toContain(">Writing</option>");

    const dashboardResponse = await fetchHandler(
      new Request("http://localhost/?view=phases", {
        headers: { cookie },
      }),
      env,
    );

    const dashboardBody = await dashboardResponse.text();
    expect(dashboardResponse.status).toBe(200);
    expect(dashboardBody).toContain("Early work");
    expect(dashboardBody).toContain("Writing");
    expect(dashboardBody).not.toContain("Planning research + Researching");
    expect(dashboardBody).not.toContain("Editing + Submitted");
  });

  it("can reset dashboard lane settings back to the defaults", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    await fetchHandler(
      sameOriginRequest("http://localhost/actions/save-dashboard-lane-settings", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams([
          ["laneLabel0", "Early work"],
          ["laneLabel2", "Writing"],
        ]),
      }),
      env,
    );

    expect(env.DB.appSecrets).toHaveLength(1);

    const resetResponse = await fetchHandler(
      sameOriginRequest("http://localhost/actions/reset-dashboard-lane-settings", {
        method: "POST",
        headers: { cookie },
      }),
      env,
    );

    expect(resetResponse.status).toBe(302);
    expect(resetResponse.headers.get("location")).toBe("/data-tools?notice=Dashboard+lane+settings+reset+to+defaults");
    expect(env.DB.appSecrets).toHaveLength(0);

    const dashboardResponse = await fetchHandler(
      new Request("http://localhost/?view=phases", {
        headers: { cookie },
      }),
      env,
    );

    const dashboardBody = await dashboardResponse.text();
    expect(dashboardBody).toContain("Planning research");
    expect(dashboardBody).toContain("Researching");
    expect(dashboardBody).not.toContain("Early work");
  });

  it("renders the gantt dashboard view with assumed project timelines", async () => {
    env.DB.seedRow("students", {
      id: 2,
      name: "Editing Student",
      email: "editing@example.edu",
      degree_type: "msc",
      thesis_topic: "Late-stage draft",
      student_notes: "Needs review",
      start_date: "2026-02-15",
      current_phase: "editing",
      next_meeting_at: null,
      archived_at: null,
    });
    env.DB.seedRow("thesis_assignments", { student_id: 2, user_id: 1, assignment_role: "supervisor" });
    env.DB.seedRow("students", {
      id: 3,
      name: "No Start Student",
      email: "nostart@example.edu",
      degree_type: "bsc",
      thesis_topic: "Undefined timing",
      student_notes: "Needs a start date",
      start_date: null,
      current_phase: "research_plan",
      next_meeting_at: null,
      archived_at: null,
    });
    env.DB.seedRow("thesis_assignments", { student_id: 3, user_id: 1, assignment_role: "supervisor" });

    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    const response = await fetchHandler(
      new Request("http://localhost/?view=gantt", {
        headers: { cookie },
      }),
      env,
    );

    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain('data-workspace-view-button="gantt"');
    expect(body).toContain("Advisor workload across assumed thesis timelines.");
    expect(body).toContain("data-gantt-student-row");
    expect(body).toContain("MSc · Researching");
    expect(body).toContain("MSc · Editing");
    expect(body).toContain("Start date needed");
  });

  it("rolls back a phase change if writing the audit entry fails", async () => {
    env.DB.failQueries.push(/^INSERT INTO student_phase_audit/);

    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/update-student/1", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          name: "Base Student",
          email: "base@example.edu",
          degreeType: "msc",
          thesisTopic: "Baseline supervision topic",
          studentNotes: "Baseline student note",
          startDate: "",
          currentPhase: "editing",
          nextMeetingAt: "",
        }),
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("Failed+to+save+student+update");
    expect(env.DB.students[0]?.current_phase).toBe("researching");
    expect(env.DB.phaseAuditEntries).toHaveLength(1);
    expect(env.DB.phaseAuditEntries[0]?.to_phase).toBe("researching");
  });

  it("appends imported students and logs by default", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);
    const formData = new FormData();
    formData.set("legacySupervisor", "1");
    formData.set(
      "importFile",
      new File(
        [
          JSON.stringify({
            app: "thesis-journey-tracker",
            schemaVersion: 1,
            exportedAt: "2026-03-23T08:00:00.000Z",
            students: [
              {
                name: "Imported Student",
                email: "imported@example.edu",
                degreeType: "dsc",
                thesisTopic: "Imported thesis",
                studentNotes: "Imported student note",
                startDate: "2026-02-01",
                currentPhase: "editing",
                nextMeetingAt: "2026-04-01T09:00:00.000Z",
                logs: [
                  {
                    happenedAt: "2026-03-20T10:00:00.000Z",
                    discussed: "Imported log",
                    agreedPlan: "Imported next step",
                    nextStepDeadline: "2026-03-30",
                  },
                ],
                phaseAudit: [
                  {
                    changedAt: "2026-03-15T08:00:00.000Z",
                    fromPhase: "research_plan",
                    toPhase: "editing",
                  },
                ],
              },
            ],
          }),
        ],
        "backup.json",
        { type: "application/json" },
      ),
    );

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/import-json", {
        method: "POST",
        headers: { cookie },
        body: formData,
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("/data-tools?notice=");
    expect(env.DB.students).toHaveLength(2);
    expect(env.DB.students[1]?.name).toBe("Imported Student");
    expect(env.DB.students[1]?.student_notes).toBe("Imported student note");
    expect(env.DB.students[1]?.current_phase).toBe("editing");
    expect(env.DB.meetingLogs).toHaveLength(2);
    expect(env.DB.meetingLogs[1]?.discussed).toBe("Imported log");
    expect(env.DB.phaseAuditEntries).toHaveLength(2);
    expect(env.DB.phaseAuditEntries[1]?.to_phase).toBe("editing");
  });

  it.each([
    ["administrator rights are removed", "is_admin = 0", "append"],
    ["the account is disabled", "disabled_at = '2026-03-23T08:00:00Z'", "replace"],
    ["the session is revoked", "session_version = session_version + 1", "replace"],
  ])("preserves the cohort when %s before the import commits", async (_reason, change, mode) => {
    await seedTestUsers(env.DB, [{ name: "Backup operator", password: "operator-password", role: "readonly", isAdmin: true }]);
    const cookie = await loginWithPassword(fetchHandler, env, "Backup operator", "operator-password");
    env.REPLACE_IMPORT_ENABLED = "1";
    const form = new FormData();
    form.set("legacySupervisor", "1");
    form.set("mode", mode);
    form.set("confirmReplace", "yes");
    const backup = {
      app: "thesis-journey-tracker",
      schemaVersion: 1,
      students: [{ name: "Imported", degreeType: "msc", currentPhase: "editing" }],
    };
    form.set("importFile", new File([JSON.stringify(backup)], "backup.json"));

    const batch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, "batch").mockImplementationOnce((statements) => {
      env.DB.sqlite.prepare(`UPDATE app_users SET ${change} WHERE name = ?`).run("Backup operator");
      return batch(statements);
    });
    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/import-json", { method: "POST", headers: { cookie }, body: form }),
      env,
    );
    expect(response.headers.get("location")).toContain("/data-tools?error=");
    expect(env.DB.students.map((student) => student.name)).toEqual(["Base Student"]);
    expect(env.DB.meetingLogs).toHaveLength(1);
    expect(env.DB.phaseAuditEntries).toHaveLength(1);
    expect(env.DB.sqlite.prepare("SELECT user_id, assignment_role FROM thesis_assignments").all()).toEqual([
      { user_id: 1, assignment_role: "supervisor" },
    ]);
  });

  it("rejects imports that exceed the single-batch D1 safety limit", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);

    const oversizedStudents = Array.from({ length: 751 }, (_, index) => ({
      name: `Imported Student ${index + 1}`,
      email: null,
      degreeType: "msc",
      thesisTopic: null,
      studentNotes: null,
      startDate: "2026-02-01",
      currentPhase: "research_plan",
      nextMeetingAt: null,
      logs: [],
      phaseAudit: [],
    }));

    const formData = new FormData();
    formData.set(
      "importFile",
      new File(
        [
          JSON.stringify({
            app: "thesis-journey-tracker",
            schemaVersion: 1,
            exportedAt: "2026-03-23T08:00:00.000Z",
            students: oversizedStudents,
          }),
        ],
        "backup.json",
        { type: "application/json" },
      ),
    );

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/import-json", {
        method: "POST",
        headers: { cookie },
        body: formData,
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("Import%20is%20too%20large%20for%20a%20single%20D1%20batch");
    expect(env.DB.students).toHaveLength(1);
    expect(env.DB.meetingLogs).toHaveLength(1);
    expect(env.DB.phaseAuditEntries).toHaveLength(1);
  });

  it("requires confirmation before replacement import", async () => {
    env.REPLACE_IMPORT_ENABLED = "1";
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);
    const formData = new FormData();
    formData.set(
      "importFile",
      new File(
        [
          JSON.stringify({
            app: "thesis-journey-tracker",
            schemaVersion: 1,
            exportedAt: "2026-03-23T08:00:00.000Z",
            students: [],
          }),
        ],
        "backup.json",
        { type: "application/json" },
      ),
    );
    formData.set("mode", "replace");

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/import-json", {
        method: "POST",
        headers: { cookie },
        body: formData,
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("Confirm+replacement+before+importing");
    expect(env.DB.students).toHaveLength(1);
    expect(env.DB.meetingLogs).toHaveLength(1);
    expect(env.DB.phaseAuditEntries).toHaveLength(1);
  });

  it("replaces the current dataset when replacement is confirmed", async () => {
    env.REPLACE_IMPORT_ENABLED = "1";
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);
    const formData = new FormData();
    formData.set("legacySupervisor", "1");
    formData.set(
      "importFile",
      new File(
        [
          JSON.stringify({
            app: "thesis-journey-tracker",
            schemaVersion: 1,
            exportedAt: "2026-03-23T08:00:00.000Z",
            students: [
              {
                name: "Replacement Student",
                email: null,
                degreeType: "bsc",
                thesisTopic: null,
                startDate: null,
                currentPhase: "research_plan",
                nextMeetingAt: null,
                logs: [],
                phaseAudit: [
                  {
                    changedAt: "2026-01-20T08:00:00.000Z",
                    fromPhase: "research_plan",
                    toPhase: "researching",
                  },
                ],
              },
            ],
          }),
        ],
        "backup.json",
        { type: "application/json" },
      ),
    );
    formData.set("mode", "replace");
    formData.set("confirmReplace", "yes");

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/import-json", {
        method: "POST",
        headers: { cookie },
        body: formData,
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(env.DB.students).toHaveLength(1);
    expect(env.DB.students[0]?.name).toBe("Replacement Student");
    expect(env.DB.meetingLogs).toHaveLength(0);
    expect(env.DB.phaseAuditEntries).toHaveLength(1);
    expect(env.DB.phaseAuditEntries[0]?.to_phase).toBe("researching");
  });

  it("blocks replacement imports unless they are explicitly enabled", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);
    const formData = new FormData();
    formData.set(
      "importFile",
      new File(
        [
          JSON.stringify({
            app: "thesis-journey-tracker",
            schemaVersion: 1,
            exportedAt: "2026-03-23T08:00:00.000Z",
            students: [],
          }),
        ],
        "backup.json",
        { type: "application/json" },
      ),
    );
    formData.set("mode", "replace");
    formData.set("confirmReplace", "yes");

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/import-json", {
        method: "POST",
        headers: { cookie },
        body: formData,
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("Replacement+imports+are+disabled+in+this+environment");
    expect(env.DB.students).toHaveLength(1);
    expect(env.DB.meetingLogs).toHaveLength(1);
    expect(env.DB.phaseAuditEntries).toHaveLength(1);
  });

  it("keeps existing data untouched if a replacement batch fails", async () => {
    env.REPLACE_IMPORT_ENABLED = "1";
    env.DB.failQueries.push(/^INSERT INTO meeting_logs/);

    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);
    const formData = new FormData();
    formData.set("legacySupervisor", "1");
    formData.set(
      "importFile",
      new File(
        [
          JSON.stringify({
            app: "thesis-journey-tracker",
            schemaVersion: 1,
            exportedAt: "2026-03-23T08:00:00.000Z",
            students: [
              {
                name: "Replacement Student",
                email: null,
                degreeType: "bsc",
                thesisTopic: null,
                startDate: null,
                currentPhase: "research_plan",
                nextMeetingAt: null,
                logs: [
                  {
                    happenedAt: "2026-03-20T10:00:00.000Z",
                    discussed: "Imported log",
                    agreedPlan: "Imported next step",
                    nextStepDeadline: "2026-03-30",
                  },
                ],
                phaseAudit: [],
              },
            ],
          }),
        ],
        "backup.json",
        { type: "application/json" },
      ),
    );
    formData.set("mode", "replace");
    formData.set("confirmReplace", "yes");

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/import-json", {
        method: "POST",
        headers: { cookie },
        body: formData,
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("Existing%20data%20was%20left%20unchanged");
    expect(env.DB.students).toHaveLength(1);
    expect(env.DB.students[0]?.name).toBe("Base Student");
    expect(env.DB.meetingLogs).toHaveLength(1);
    expect(env.DB.meetingLogs[0]?.discussed).toBe("Initial review");
    expect(env.DB.phaseAuditEntries).toHaveLength(1);
    expect(env.DB.phaseAuditEntries[0]?.to_phase).toBe("researching");
  });

  it("rejects invalid JSON imports without changing stored data", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    expect(cookie.startsWith("thesis_session=")).toBe(true);
    const formData = new FormData();
    formData.set("importFile", new File(["not-json"], "broken.json", { type: "application/json" }));

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/import-json", {
        method: "POST",
        headers: { cookie },
        body: formData,
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("not%20valid%20JSON");
    expect(env.DB.students).toHaveLength(1);
    expect(env.DB.meetingLogs).toHaveLength(1);
    expect(env.DB.phaseAuditEntries).toHaveLength(1);
  });

  it("rejects JSON import files larger than 4 MiB", async () => {
    const cookie = await loginWithPassword(fetchHandler, env, "Advisor", "test-password");
    const formData = new FormData();
    formData.set("importFile", new File(["x".repeat(4 * 1024 * 1024 + 1)], "oversized.json", { type: "application/json" }));

    const response = await fetchHandler(
      sameOriginRequest("http://localhost/actions/import-json", {
        method: "POST",
        headers: { cookie },
        body: formData,
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/data-tools?error=Import+file+exceeds+the+4+MiB+limit");
    expect(env.DB.students).toHaveLength(1);
  });
});
