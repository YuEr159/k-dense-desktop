import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as projectsLib from "@/lib/projects";
import * as useProjectsLib from "@/lib/use-projects";
import { ProjectSettingsPanel } from "@/components/settings/project-settings-panel";

const project: projectsLib.Project = {
  id: "p1",
  name: "RNA pilot",
  description: "",
  tags: ["genomics"],
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  archived: false,
  spendLimitUsd: null,
} as projectsLib.Project;

const compaction: projectsLib.CompactionSettingsResponse = {
  enabled: true,
  reserveTokens: 16000,
  keepRecentTokens: 20000,
  autoCompactWindow: null,
  modelOverrides: {},
  invalid: [],
  bounds: {
    reserveTokens: { min: 4000, max: 1_000_000 },
    keepRecentTokens: { min: 5000, max: 200000 },
    autoCompactWindow: { min: 4000, max: 1_000_000 },
  },
};

let update: ReturnType<typeof vi.fn>;

beforeEach(() => {
  update = vi.fn(async (_id: string, patch: Partial<projectsLib.Project>) => ({ ...project, ...patch }));
  vi.spyOn(useProjectsLib, "useProjects").mockReturnValue({
    projects: [project],
    activeProjectId: "p1",
    activeProject: project,
    update,
  } as unknown as ReturnType<typeof useProjectsLib.useProjects>);
  vi.spyOn(projectsLib, "apiFetch").mockResolvedValue(
    new Response(JSON.stringify({ totalUsd: 1.5, spentUsd: 1.5 }), { status: 200 }),
  );
  vi.spyOn(projectsLib, "getProjectInstructionsStatus").mockResolvedValue("edited");
  vi.spyOn(projectsLib, "getProjectUserInstructions").mockResolvedValue({
    text: "",
    maxLength: 4_000,
  });
  vi.spyOn(projectsLib, "getProjectGuardPolicy").mockResolvedValue({
    version: 1,
    protectedPaths: ["user_data/**"],
    destructiveConfirm: true,
  });
  vi.spyOn(projectsLib, "getProjectCompaction").mockResolvedValue(compaction);
});
afterEach(() => vi.restoreAllMocks());

describe("ProjectSettingsPanel", () => {
  it("saves the general card without touching the other cards", async () => {
    const user = userEvent.setup();
    const putGuard = vi.spyOn(projectsLib, "putProjectGuardPolicy");
    const putCompaction = vi.spyOn(projectsLib, "putProjectCompaction");
    render(<ProjectSettingsPanel projectId="p1" />);

    const limit = await screen.findByLabelText(/Spend limit/);
    await user.type(limit, "25");
    const general = limit.closest("fieldset")!;
    await user.click(within(general as HTMLElement).getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(update).toHaveBeenCalledWith("p1", {
        name: "RNA pilot",
        description: "",
        tags: ["genomics"],
        spendLimitUsd: 25,
      }),
    );
    expect(putGuard).not.toHaveBeenCalled();
    expect(putCompaction).not.toHaveBeenCalled();
  });

  it("validates compaction against the server's bounds before saving", async () => {
    const user = userEvent.setup();
    const put = vi.spyOn(projectsLib, "putProjectCompaction").mockResolvedValue(compaction);
    render(<ProjectSettingsPanel projectId="p1" />);

    const reserve = await screen.findByLabelText("Reserve tokens");
    await user.clear(reserve);
    await user.type(reserve, "100");
    const card = screen.getByTestId("compaction-settings");
    await user.click(within(card).getByRole("button", { name: "Save" }));
    expect(await within(card).findByRole("alert")).toHaveTextContent(/between 4,000 and 1,000,000/);
    expect(put).not.toHaveBeenCalled();

    await user.clear(reserve);
    await user.type(reserve, "8000");
    await user.click(within(card).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith("p1", {
        enabled: true,
        reserveTokens: 8000,
        keepRecentTokens: 20000,
        autoCompactWindow: null,
      }),
    );
  });

  // The switch and the trigger are one setting, and `/autocompact` writes both.
  // The card has to agree: turning the switch off must not leave a trigger
  // looking live behind it, and the input must say so rather than accepting a
  // number it will not use.
  it("disables the trigger field and keeps the number when automatic compaction is off", async () => {
    const user = userEvent.setup();
    vi.spyOn(projectsLib, "getProjectCompaction").mockResolvedValue({
      ...compaction,
      autoCompactWindow: 400_000,
    });
    const put = vi.spyOn(projectsLib, "putProjectCompaction").mockResolvedValue({
      ...compaction,
      enabled: false,
      autoCompactWindow: 400_000,
    });
    render(<ProjectSettingsPanel projectId="p1" />);

    const trigger = await screen.findByLabelText("Start compacting at tokens");
    expect(trigger).toHaveValue(400000);
    expect(trigger).toBeEnabled();

    await user.click(screen.getByRole("switch", { name: "Automatic compaction" }));
    expect(trigger).toBeDisabled();
    // The number stays on screen: switching the trigger off must not silently
    // destroy what the user typed, or turning it back on would come up blank.
    expect(trigger).toHaveValue(400000);
    expect(
      screen.getByText(/Automatic compaction is off, so this trigger and the reserve below are not used/),
    ).toBeInTheDocument();

    await user.click(
      within(screen.getByTestId("compaction-settings")).getByRole("button", { name: "Save" }),
    );
    // Written with `enabled: false` and the trigger intact: the run route reads
    // `enabled` first, so the number cannot take effect while the switch is off.
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith("p1", {
        enabled: false,
        reserveTokens: 16000,
        keepRecentTokens: 20000,
        autoCompactWindow: 400_000,
      }),
    );
  });

  it("names the stored fields Pi would reject instead of showing them as healthy", async () => {
    vi.spyOn(projectsLib, "getProjectCompaction").mockResolvedValue({
      ...compaction,
      invalid: ["compaction.reserveTokens"],
    });
    render(<ProjectSettingsPanel projectId="p1" />);

    const card = await screen.findByTestId("compaction-settings");
    expect(within(card).getByRole("alert")).toHaveTextContent(
      "compaction.reserveTokens",
    );
  });

  it("saves guard edits on their own", async () => {
    const user = userEvent.setup();
    const put = vi.spyOn(projectsLib, "putProjectGuardPolicy").mockImplementation(async (_id, patch) => ({
      version: 1,
      protectedPaths: patch.protectedPaths ?? [],
      destructiveConfirm: patch.destructiveConfirm ?? true,
    }));
    render(<ProjectSettingsPanel projectId="p1" />);
    const paths = await screen.findByLabelText("Protected paths");
    await user.type(paths, "\nraw/*.csv");
    await user.click(within(screen.getByTestId("guard-settings")).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith("p1", {
        protectedPaths: ["user_data/**", "raw/*.csv"],
        destructiveConfirm: true,
      }),
    );
  });

  it("confirms before restoring an edited AGENTS.md", async () => {
    const user = userEvent.setup();
    const restore = vi.spyOn(projectsLib, "restoreProjectInstructions").mockResolvedValue("current");
    render(<ProjectSettingsPanel projectId="p1" />);
    await user.click(await screen.findByRole("button", { name: "Restore default instructions" }));
    expect(restore).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("button", { name: "Restore defaults" }));
    await waitFor(() => expect(restore).toHaveBeenCalledWith("p1"));
    expect(await screen.findByText(/Up to date/)).toBeInTheDocument();
  });

  it("saves your instructions without touching the other cards", async () => {
    const user = userEvent.setup();
    const put = vi.spyOn(projectsLib, "putProjectUserInstructions").mockResolvedValue({
      text: "Use R for statistics.",
      maxLength: 4_000,
    });
    const putCompaction = vi.spyOn(projectsLib, "putProjectCompaction");
    const putGuard = vi.spyOn(projectsLib, "putProjectGuardPolicy");
    render(<ProjectSettingsPanel projectId="p1" />);

    const field = await screen.findByLabelText("Your instructions");
    await user.type(field, "Use R for statistics.");
    const card = document.querySelector("#user-instructions") as HTMLElement;
    await user.click(within(card).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(put).toHaveBeenCalledWith("p1", "Use R for statistics."));
    expect(putCompaction).not.toHaveBeenCalled();
    expect(putGuard).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});
