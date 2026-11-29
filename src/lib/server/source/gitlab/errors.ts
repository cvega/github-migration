export class GitLabApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "GitLabApiError";
  }
}

export class GitLabPullMirrorAbsentError extends GitLabApiError {
  constructor() {
    super(400, "GitLab reported no active pull mirror");
    this.name = "GitLabPullMirrorAbsentError";
  }
}

export class GitLabRequestBudgetError extends GitLabApiError {
  constructor() {
    super(0, "GitLab API request budget exhausted");
    this.name = "GitLabRequestBudgetError";
  }
}

export class GitLabPaginationError extends GitLabApiError {
  constructor(message: string) {
    super(200, message);
    this.name = "GitLabPaginationError";
  }
}
