/**
 * The instruction block one agent session starts with.
 *
 * The runtime appends it to the system prompt once, when it creates the
 * session, so a session keeps what it started with: the project page says so
 * rather than implying a running chat picks up a new value.
 *
 * Three parts compose here: the app's own instruction from `systemInstruction`,
 * the active project's, and an optional memory block from local retrieval.
 * Any part may be absent, and its heading (or block) goes with it. The text is
 * never logged and never stored: it travels as the start argument, and the
 * runtime keeps it in the prompt alone.
 */

const APP_HEADING = "App instructions:";
const PROJECT_HEADING = "Project instructions:";

/**
 * The block for one start, or "" when no part carries text.
 *
 * Each part is trimmed, and blank means absent. A present app or project part
 * is its heading on one line and the text after it; a present memory block is
 * appended as its own part, already headed by the prompt block. The parts are
 * joined by one blank line, and the result is trimmed again, so a start with
 * no part sends nothing.
 */
export function agentInstructionText(
  app: string,
  project: string | null | undefined,
  memoryBlock: string = ""
): string {
  const parts: string[] = [];
  const appText = app.trim();
  if (appText !== "") parts.push(`${APP_HEADING}\n${appText}`);
  const projectText = project?.trim() ?? "";
  if (projectText !== "") parts.push(`${PROJECT_HEADING}\n${projectText}`);
  const memoryText = memoryBlock.trim();
  if (memoryText !== "") parts.push(memoryText);
  return parts.join("\n\n").trim();
}
