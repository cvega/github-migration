export interface OperationResult<T> {
  data: T;
  init?: ResponseInit;
}

export function operationResult<T>(data: T, init?: ResponseInit): OperationResult<T> {
  return { data, init };
}
