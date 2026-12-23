import { describe, expect, it, vi } from "vitest";
import { renderStudentsTable } from "./students-table.htmlisp";
import { getDefaultDashboardLanes } from "../../dashboard-lanes";
import type { Student } from "../../students/store";
import type { DashboardFilters } from "../types";

function buildStudent(overrides: Partial<Student> = {}): Student {
  return {
    id: 1,
    name: "Test Student",
    email: "test@example.edu",
    degreeType: "msc",
    thesisTopic: "Test topic",
    studentNotes: null,
    startDate: "2026-01-01",
    currentPhase: "researching",
    nextMeetingAt: null,
    archivedAt: null,
    logCount: 0,
    lastLogAt: null,
    ...overrides,
  };
}

const DEFAULT_FILTERS: DashboardFilters = {
  scope: "active",
  search: "",
  degree: "",
  phase: "",
  status: "",
  viewMode: "list",
  sortKey: "nextMeeting",
  sortDirection: "asc",
};

describe("students table", () => {
  it("shows a sortable thesis topic column and keeps topics in mobile summaries", () => {
    const html = renderStudentsTable(
      [buildStudent({ thesisTopic: "AI & Design" }), buildStudent({ id: 2, thesisTopic: null })],
      null,
      DEFAULT_FILTERS,
      getDefaultDashboardLanes(),
      "",
      "",
      "",
      "",
    );

    expect(html).toContain('data-sort-key="topic"');
    expect(html).toContain(">Thesis topic</span>");
    expect(html).toMatch(/<\/td>\s*<td[^>]*>AI &amp; Design<\/td>/);
    expect(html).toContain(">—</td>");
    expect(html.match(/>AI &amp; Design<\/span>/g)).toHaveLength(1);
    expect(html).not.toContain(">null</span>");
  });

  it("distinguishes near meetings from later scheduled meetings", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-06T12:00:00.000Z"));
    try {
      const html = renderStudentsTable(
        [
          buildStudent({ id: 1, name: "Soon", nextMeetingAt: "2026-11-08T12:00:00.000Z" }),
          buildStudent({ id: 2, name: "Later", nextMeetingAt: "2026-11-16T12:00:00.000Z" }),
        ],
        null,
        DEFAULT_FILTERS,
        getDefaultDashboardLanes(),
        "",
        "",
        "",
        "",
      );

      expect(html).toMatch(/data-student-id="1"[^>]*data-status-id="within_3_days"[^>]*>[\s\S]*?Meeting soon/);
      expect(html).toMatch(/data-student-id="2"[^>]*data-status-id="scheduled"[^>]*>[\s\S]*?Scheduled/);
      expect(html).toContain('value="within_3_days">Meeting within 3 days</option>');
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders the selected row with the same highlight classes used by client-side selection", () => {
    const html = renderStudentsTable(
      [buildStudent({ id: 13, name: "Selected Student" }), buildStudent({ id: 14, name: "Other Student", currentPhase: "editing" })],
      buildStudent({ id: 13, name: "Selected Student" }),
      DEFAULT_FILTERS,
      getDefaultDashboardLanes(),
      "<div>Gantt</div>",
      "<div>Phases</div>",
      "<div>Panel</div>",
      "<div>Empty</div>",
      { canCreate: true },
    );

    const selectedRowMatch = html.match(
      /<tr class="([^"]+)" data-student-row data-select-href="\/\?selected=13" data-student-id="13"[\s\S]*?aria-selected="true"/,
    );
    expect(selectedRowMatch).not.toBeNull();

    const selectedRowClass = selectedRowMatch?.[1] || "";
    expect(selectedRowClass).toContain("bg-app-brand-soft");
    expect(selectedRowClass).toContain("dark:bg-app-brand-soft-dark/20");
    expect(selectedRowClass).not.toContain("bg-app-brand-soft/90");
    expect(selectedRowClass).not.toContain("dark:bg-app-brand-soft-dark/25");
  });

  it("formats next meetings using the explicit table timezone", () => {
    const html = renderStudentsTable(
      [buildStudent({ id: 13, name: "Selected Student", nextMeetingAt: "2026-04-10T09:00:00.000Z" })],
      null,
      DEFAULT_FILTERS,
      getDefaultDashboardLanes(),
      "<div>Gantt</div>",
      "<div>Phases</div>",
      "<div>Panel</div>",
      "<div>Empty</div>",
      { timeZone: "UTC" },
    );

    expect(html).toContain("10 Apr 2026, 09:00 UTC");
    expect(html).not.toContain("10 Apr 2026, 12:00 EEST");
  });

  it("uses customized phase labels in the list view and phase filter", () => {
    const html = renderStudentsTable(
      [buildStudent({ id: 13, name: "Selected Student", currentPhase: "researching" })],
      null,
      DEFAULT_FILTERS,
      [
        { label: "Planning research", phaseId: "research_plan" },
        { label: "Deep work", phaseId: "researching" },
        { label: "Editing", phaseId: "editing" },
        { label: "Submitted", phaseId: "submitted" },
      ],
      "<div>Gantt</div>",
      "<div>Phases</div>",
      "<div>Panel</div>",
      "<div>Empty</div>",
    );

    expect(html).toContain(">Deep work</td>");
    expect(html).toContain(">Deep work</option>");
    expect(html).not.toContain(">Researching</td>");
  });

  it("includes the gantt workspace toggle", () => {
    const html = renderStudentsTable(
      [buildStudent()],
      null,
      { ...DEFAULT_FILTERS, viewMode: "gantt" },
      getDefaultDashboardLanes(),
      "<div>Gantt</div>",
      "<div>Phases</div>",
      "<div>Panel</div>",
      "<div>Empty</div>",
    );

    expect(html).toContain('data-workspace-view-button="gantt"');
    expect(html).toContain('aria-pressed="true"><span class="leading-tight">Gantt</span>');
  });

  it("renders archived students as a history-focused list with archive dates", () => {
    const html = renderStudentsTable(
      [buildStudent({ name: "Archived Student", archivedAt: "2026-06-18T09:00:00.000Z", logCount: 7 })],
      null,
      { ...DEFAULT_FILTERS, scope: "archived", sortKey: "archived", sortDirection: "desc" },
      getDefaultDashboardLanes(),
      "<div>Gantt</div>",
      "<div>Phases</div>",
      "<div>Panel</div>",
      "<div>Empty</div>",
      { canCreate: true, timeZone: "UTC", activeStudentCount: 3, archivedStudentCount: 1 },
    );

    expect(html).toContain("Archived students");
    expect(html).toContain("Archived (local)");
    expect(html).toContain("18 Jun 2026, 09:00 UTC");
    expect(html).toContain('href="/?scope=archived&amp;sort=archived&amp;dir=desc"');
    expect(html).not.toContain("Meeting status");
    expect(html).not.toContain("<div>Metrics</div>");
    expect(html).not.toContain('data-workspace-view-button="gantt"');
  });
});
