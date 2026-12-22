import { formatDateTime, toDateTimeLocalInput } from "../../formatting";
import { raw } from "../../htmlisp";
import type { DashboardLaneDefinition } from "../../dashboard-lanes";
import type { SupervisionOptions } from "../../auth/access-management";
import { DEGREE_TYPES, getDegreeLabel, getPhaseLabel, getStudentFormValues, getTargetSubmissionDate, PHASES } from "../../students";
import type { MeetingLog, PhaseAuditEntry, Student } from "../../students/store";
import { describeMeetingSchedule } from "../../students/recurrence";
import { FIELD_CONTROL, FORM_STACK, renderButton, renderInputField, renderSelectField, renderTextareaField } from "../../ui";
import type { DashboardFilters } from "../types";
import { renderView } from "../shared.htmlisp";
import { DATETIME_LOCAL_HALF_HOUR_STEP } from "./date-time";
import { renderStudentFormFields } from "./form-fields";

interface StudentPanelOptions {
  supervision?: SupervisionOptions | null;
  canEdit?: boolean;
  canManage?: boolean;
  dashboardLanes?: DashboardLaneDefinition[];
  filters?: DashboardFilters;
  timeZone?: string;
}

export function renderEmptySelectedPanel(message = "Select a student to record meeting notes."): string {
  return renderView('<p class="text-sm text-app-text-muted dark:text-app-text-muted-dark" &children="message"></p>', { message });
}

function phaseLabel(phaseId: string, lanes: DashboardLaneDefinition[]): string {
  return lanes.find((lane) => lane.phaseId === phaseId)?.label || getPhaseLabel(phaseId, PHASES);
}

function renderLog(log: MeetingLog, timeZone?: string): string {
  return renderView(
    `<article class="space-y-2 py-2 text-sm">
      <p class="text-xs text-app-text-muted dark:text-app-text-muted-dark" &children="timestamp"></p>
      <div><h4 class="font-medium">Discussion</h4><p class="mt-1 whitespace-pre-wrap break-words" &children="discussed"></p></div>
      <div><h4 class="font-medium">Next actions</h4><p class="mt-1 whitespace-pre-wrap break-words" &children="agreedPlan"></p></div>
      <p &visibleIf="hasDeadline" class="text-xs">Next-step deadline: <span &children="deadline"></span></p>
    </article>`,
    {
      timestamp: formatDateTime(log.happenedAt, timeZone),
      discussed: log.discussed,
      agreedPlan: log.agreedPlan,
      hasDeadline: Boolean(log.nextStepDeadline),
      deadline: log.nextStepDeadline || "",
    },
  );
}

function disclosure(label: string, content: string, attrs = ""): string {
  return renderView(`<details ${attrs}><summary &children="label"></summary><div class="mt-3" &children="content"></div></details>`, {
    label,
    content: raw(content),
  });
}

function renderMyRole(student: Student, team: SupervisionOptions, hiddenReturn: string): string {
  const { current, replacements, isSupervisor } = team;
  const role = renderView('<p class="mb-2 text-sm font-medium" &children="label"></p>', {
    label: isSupervisor
      ? team.isAdvisor
        ? "Your roles: Supervisor and advisor"
        : "Your role: Supervisor"
      : `Your role: Advisor · Supervisor: ${current.name}`,
  });
  if (!replacements.length) {
    return (
      role +
      renderView('<p class="mb-4 text-sm"><a class="underline" &href="href">Manage supervision rights</a></p>', {
        href: `/access?studentId=${student.id}`,
      })
    );
  }
  const choice = isSupervisor
    ? renderSelectField({
        label: "New supervisor",
        name: "accountId",
        value: "",
        attrs: { required: true },
        options: [{ value: "", label: "Select a supervisor" }, ...replacements.map(({ id, name }) => ({ value: String(id), label: name }))],
      })
    : renderView('<input type="hidden" name="accountId" &value="id" />', { id: String(replacements[0].id) });
  return (
    role +
    renderView(
      `<form method="post" action="/access" class="mb-4 grid gap-2 border-b border-app-line pb-4 dark:border-app-line-dark" &data-confirm-message="confirm">
      <input type="hidden" name="action" value="correct-my-role" />
      <input type="hidden" name="studentId" &value="studentId" />
      <input type="hidden" name="previousLead" &value="previousLead" />
      <fragment &children="hiddenReturn"></fragment>
      <fragment &children="choice"></fragment>
      <p class="text-xs text-app-text-muted dark:text-app-text-muted-dark" &children="explanation"></p>
      <fragment &children="button"></fragment>
    </form>`,
      {
        studentId: String(student.id),
        previousLead: String(current.id),
        hiddenReturn: raw(hiddenReturn),
        choice: raw(choice),
        explanation: isSupervisor ? "You’ll keep access as an advisor." : `${current.name} will stay on the thesis as an advisor.`,
        confirm: `Change the supervisor for ${student.name} and keep the previous supervisor as an advisor?`,
        button: raw(
          renderButton({ label: isSupervisor ? "Change my role to advisor" : "Make me supervisor", type: "submit", variant: "neutral" }),
        ),
      },
    )
  );
}

function renderRecordActions(student: Student, hiddenReturn: string): string {
  function actionForm(action: "archive" | "restore" | "delete", label: string, confirmMessage: string): string {
    return renderView(
      `<form &action="action" method="post" class="grid" &data-confirm-message="confirmMessage">
        <fragment &children="hiddenReturn"></fragment><fragment &children="button"></fragment>
      </form>`,
      {
        action: `/actions/${action}-student/${student.id}`,
        confirmMessage,
        hiddenReturn: raw(hiddenReturn),
        button: raw(renderButton({ label, type: "submit", variant: action === "delete" ? "dangerBlock" : "neutral" })),
      },
    );
  }

  const actions = renderView(
    `<div class="grid justify-items-start gap-2">
      <fragment &children="manageAdvisors"></fragment>
      <fragment &children="archiveOrRestore"></fragment>
      <fragment &children="deleteStudent"></fragment>
    </div>`,
    {
      manageAdvisors: raw(renderButton({ label: "Manage advisors", href: `/access?studentId=${student.id}`, variant: "neutral" })),
      archiveOrRestore: raw(
        student.archivedAt
          ? actionForm("restore", "Restore to active students", `Restore ${student.name} to active students?`)
          : actionForm("archive", "Archive student", `Archive ${student.name}? Supervision history will be retained.`),
      ),
      deleteStudent: raw(
        student.archivedAt
          ? actionForm(
              "delete",
              "Permanently delete student",
              `Permanently delete ${student.name} (record #${student.id}) and all supervision history for this record? This cannot be undone.`,
            )
          : "",
      ),
    },
  );
  return disclosure("Record actions", actions);
}

export function renderSelectedStudentPanel(
  student: Student,
  logs: MeetingLog[],
  phaseAudit: PhaseAuditEntry[],
  options: StudentPanelOptions = {},
): string {
  const { canEdit = true, canManage = false, dashboardLanes = [], filters, timeZone } = options;
  const editable = canEdit && !student.archivedAt;
  const params = new URLSearchParams({ selected: String(student.id) });
  if (filters) {
    if (filters.scope === "archived") params.set("scope", "archived");
    for (const key of ["search", "degree", "phase", "status"] as const) {
      if (filters[key]) params.set(key, filters[key]);
    }
    if (filters.viewMode !== "list") params.set("view", filters.viewMode);
    if (filters.sortKey !== "nextMeeting" || filters.sortDirection !== "asc") {
      params.set("sort", filters.sortKey);
      params.set("dir", filters.sortDirection);
    }
  }
  const returnTo = `/?${params.toString()}`;
  const hiddenReturn = renderView('<input type="hidden" name="returnTo" &value="returnTo" />', { returnTo });
  const fields = renderStudentFormFields({ values: getStudentFormValues(student, timeZone), dashboardLanes });
  const editForm = renderView(
    `<form &action="action" method="post" &class="formStack" data-student-draft="edit">
      <fragment &children="hiddenReturn"></fragment>
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <fragment &children="nameField"></fragment><fragment &children="emailField"></fragment>
        <fragment &children="degreeField"></fragment><fragment &children="phaseField"></fragment>
        <fragment &children="topicField"></fragment><fragment &children="startDateField"></fragment>
        <fragment &children="nextMeetingField"></fragment>
      </div>
      <fragment &children="notesField"></fragment>
      <p class="text-xs text-app-text-muted dark:text-app-text-muted-dark">MSc target: six months from the start date.</p>
      <fragment &children="save"></fragment>
    </form>`,
    {
      action: `/actions/update-student/${student.id}`,
      formStack: FORM_STACK,
      hiddenReturn: raw(hiddenReturn),
      ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, raw(value)])),
      save: raw(renderButton({ label: "Save student updates", type: "submit", variant: "primary" })),
    },
  );
  const overview = renderView(
    `<dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
      <dt>Email</dt><dd class="break-words" &children="email"></dd>
      <dt>Start date</dt><dd &children="startDate"></dd>
      <dt>Target</dt><dd &children="target"></dd>
      <dt>Student notes</dt><dd class="whitespace-pre-wrap break-words" &children="notes"></dd>
    </dl>`,
    {
      email: student.email || "Not set",
      startDate: student.startDate || "Not set",
      target: getTargetSubmissionDate(student) || "Not set",
      notes: student.studentNotes || "Not set",
    },
  );
  const noteForm = renderView(
    `<section class="border-t border-app-line pt-3 dark:border-app-line-dark">
      <div class="flex items-baseline justify-between gap-2">
        <h3 class="text-sm font-semibold">New meeting note</h3>
        <span data-draft-status class="text-xs text-app-text-muted dark:text-app-text-muted-dark" role="status"></span>
      </div>
      <form &action="action" method="post" class="mt-3 space-y-3" data-student-draft="log">
        <fragment &children="hiddenReturn"></fragment>
        <fragment &children="happenedAt"></fragment>
        <fragment &children="discussed"></fragment>
        <fragment &children="agreedPlan"></fragment>
        <label class="block text-sm">Follow-up
          <select name="followUpAction" &class="selectClass">
            <option &value="followUpValue" &children="followUpLabel"></option>
            <option value="clear">Not booked</option>
            <option value="set">Set new meeting</option>
          </select>
        </label>
        <div data-next-meeting-field><fragment &children="nextMeeting"></fragment></div>
        <fragment &children="save"></fragment>
        <p data-save-error class="hidden text-sm text-app-danger-text dark:text-app-danger-text-dark" role="alert"></p>
      </form>
    </section>`,
    {
      action: `/actions/add-log/${student.id}`,
      hiddenReturn: raw(hiddenReturn),
      selectClass: `mt-1 ${FIELD_CONTROL}`,
      followUpValue: student.meetingSchedule ? "keep" : "next-week",
      followUpLabel: student.meetingSchedule ? "Continue repeating schedule" : "Same time next week",
      happenedAt: raw(
        renderInputField({
          label: "Meeting time",
          name: "happenedAt",
          type: "datetime-local",
          required: true,
          value: toDateTimeLocalInput(student.nextMeetingAt ?? new Date().toISOString(), timeZone),
          className: FIELD_CONTROL,
          attrs: DATETIME_LOCAL_HALF_HOUR_STEP,
        }),
      ),
      discussed: raw(
        renderTextareaField({ label: "Discussion", name: "discussed", required: true, className: FIELD_CONTROL, attrs: { rows: "3" } }),
      ),
      agreedPlan: raw(
        renderTextareaField({ label: "Next actions", name: "agreedPlan", required: true, className: FIELD_CONTROL, attrs: { rows: "3" } }),
      ),
      nextMeeting: raw(
        renderInputField({
          label: "Next meeting",
          name: "nextMeetingAt",
          type: "datetime-local",
          className: FIELD_CONTROL,
          attrs: DATETIME_LOCAL_HALF_HOUR_STEP,
        }),
      ),
      save: raw(renderButton({ label: "Save note", type: "submit", variant: "primary" })),
    },
  );
  const latestLog = logs[0];
  const lastMeeting = renderView(
    `<section><h3 class="text-xs font-semibold uppercase tracking-wide">Last meeting</h3><fragment &children="content"></fragment></section>`,
    {
      content: raw(
        latestLog
          ? renderLog(latestLog, timeZone)
          : '<p class="py-3 text-sm text-app-text-muted dark:text-app-text-muted-dark">No meeting notes yet.</p>',
      ),
    },
  );
  const audit =
    phaseAudit
      .map((entry) =>
        renderView(
          '<p class="py-2 text-sm"><span class="block text-xs text-app-text-muted dark:text-app-text-muted-dark" &children="timestamp"></span><span &children="transition"></span></p>',
          {
            timestamp: formatDateTime(entry.changedAt, timeZone),
            transition: `${phaseLabel(entry.fromPhase, dashboardLanes)} → ${phaseLabel(entry.toPhase, dashboardLanes)}`,
          },
        ),
      )
      .join("") || '<p class="text-sm">No phase changes recorded yet.</p>';
  return renderView(
    `<article class="space-y-3" &data-panel-student-id="studentId">
      <div class="back-to-students"><button type="button" data-back-to-students class="text-sm text-app-brand underline dark:text-app-brand-ring">← Back to students</button></div>
      <header>
        <div class="flex items-start justify-between gap-3">
          <h2 data-selected-student-heading="1" tabindex="-1" class="text-xl font-semibold break-words" &children="name"></h2>
          <fragment &children="close"></fragment>
        </div>
        <p &visibleIf="hasTopic" class="mt-1 text-sm text-app-text-muted dark:text-app-text-muted-dark break-words" &children="topic"></p>
        <p class="mt-2 text-xs text-app-text-muted dark:text-app-text-muted-dark" &children="summary"></p>
        <p class="mt-1 text-xs text-app-text-muted dark:text-app-text-muted-dark" &children="meeting"></p>
        <p &visibleIf="archived" class="mt-2 text-sm font-medium" &children="archiveDate"></p>
        <p &visibleIf="readonly" class="mt-2 text-xs">Read-only</p>
      </header>
      <fragment &children="lastMeeting"></fragment>
      <fragment &visibleIf="editable" &children="noteForm"></fragment>
      <div>
        <fragment &children="details"></fragment>
        <fragment &children="earlierNotes"></fragment>
        <fragment &children="phaseHistory"></fragment>
        <fragment &children="recordActions"></fragment>
      </div>
    </article>`,
    {
      studentId: String(student.id),
      name: student.name,
      hasTopic: Boolean(student.thesisTopic),
      topic: student.thesisTopic || "",
      summary: `${getDegreeLabel(student.degreeType, DEGREE_TYPES)} · ${phaseLabel(student.currentPhase, dashboardLanes)} · Target ${getTargetSubmissionDate(student) || "not set"}`,
      meeting: `Next meeting: ${student.nextMeetingAt ? formatDateTime(student.nextMeetingAt, timeZone) : "Not booked"}${student.meetingSchedule ? ` · ${describeMeetingSchedule(student.meetingSchedule)}` : ""}`,
      archived: Boolean(student.archivedAt),
      archiveDate: student.archivedAt ? `Archived ${formatDateTime(student.archivedAt, timeZone)}` : "",
      readonly: !canEdit,
      editable,
      close: raw(
        renderButton({
          label: "Close",
          type: "button",
          variant: "inline",
          attrs: { id: "closeSelectedStudentPanelButton", "aria-label": "Close student workspace" },
        }),
      ),
      lastMeeting: raw(lastMeeting),
      noteForm: raw(noteForm),
      details: raw(
        disclosure(
          editable ? "Edit details" : "Student details",
          (options.supervision ? renderMyRole(student, options.supervision, hiddenReturn) : "") + (editable ? editForm : overview),
          "data-student-details",
        ),
      ),
      earlierNotes: raw(
        disclosure(
          `Earlier notes (${Math.max(0, logs.length - 1)})`,
          logs
            .slice(1)
            .map((log) => renderLog(log, timeZone))
            .join("") || '<p class="text-sm">No earlier notes.</p>',
        ),
      ),
      phaseHistory: raw(disclosure(`Phase history (${phaseAudit.length})`, audit)),
      recordActions: raw(canManage ? renderRecordActions(student, hiddenReturn) : ""),
    },
  );
}
