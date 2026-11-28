/** A failure meant for the user: printed without a stack trace. */
export class DeployerError extends Error {
  constructor(message: string, readonly exitCode = 1) {
    super(message)
    this.name = 'DeployerError'
  }
}

/** The user (or a signal) stopped the task. */
export class CancelledError extends DeployerError {
  constructor(message = 'Cancelled') {
    super(message, 130)
    this.name = 'CancelledError'
  }
}
