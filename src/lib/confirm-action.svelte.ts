import { describeRequestFailure } from "$lib/api-error";

/**
 * A request that one dialog confirms: whether the dialog is open, whether the
 * request is in flight, and why the last attempt failed. Each action decides
 * when its dialog closes, because some close before their final refresh.
 */
export class ConfirmAction {
  open = $state(false);
  submitting = $state(false);
  error = $state("");

  /** @param failureFallback Names the action when a thrown value carries no message. */
  constructor(private readonly failureFallback: string) {}

  /** Open the dialog; `clearError` drops the reason a previous attempt failed. */
  show(options: { clearError?: boolean } = {}): void {
    if (options.clearError) this.error = "";
    this.open = true;
  }

  close(): void {
    this.open = false;
  }

  /**
   * Run the confirmed request. It resolves to the reason it failed, or null on
   * success; a thrown error becomes the shown reason.
   */
  async submit(request: () => Promise<string | null>): Promise<void> {
    this.error = "";
    this.submitting = true;
    try {
      const failure = await request();
      if (failure !== null) this.error = failure;
    } catch (error) {
      this.error = describeRequestFailure(error, this.failureFallback);
    } finally {
      this.submitting = false;
    }
  }
}
