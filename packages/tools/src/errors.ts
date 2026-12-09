/** An expected tool failure, like a missing file. Its message goes back to the model as is. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export class DuplicateToolError extends Error {
  constructor(name: string) {
    super(`Two tools are named "${name}". Tool names must be unique.`);
    this.name = "DuplicateToolError";
  }
}
