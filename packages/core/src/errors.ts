export class HarnessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The model hit its output limit in the middle of a tool call, so the input can't be trusted. */
export class TruncatedToolCallError extends HarnessError {
  constructor() {
    super("The model ran out of output tokens in the middle of a tool call.");
  }
}

export class StepLimitError extends HarnessError {
  readonly maxSteps: number;

  constructor(maxSteps: number) {
    super(`The turn did not finish within ${maxSteps} model calls.`);
    this.maxSteps = maxSteps;
  }
}

/** A provider returned items made by another provider, which would break replay. */
export class ProviderMismatchError extends HarnessError {
  constructor(expected: string, received: string) {
    super(`This session uses the ${expected} provider but received a ${received} turn.`);
  }
}

/** The tool runner must answer every call exactly once, in the order the model made them. */
export class ToolResultMismatchError extends HarnessError {
  constructor(expected: readonly string[], received: readonly string[]) {
    super(
      `Tool results must match the calls. Expected [${expected.join(", ")}], got [${received.join(", ")}].`,
    );
  }
}

export class FakeProviderExhaustedError extends HarnessError {
  constructor(call: number) {
    super(`The fake provider has no scripted turn for call ${call}.`);
  }
}
