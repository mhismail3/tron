import { authorizationRequestId, TaskAuthorizationError, type TaskAuthorization, type TaskAuthorizationRequest } from "../src/kernel/tasks/task-authorization.js";

export async function issueGrant(owner: TaskAuthorization, request: TaskAuthorizationRequest,
  input: { decisionId: string; approved?: boolean; expiresAt: number }) {
  let requestId = authorizationRequestId(request);
  await owner.authorize(request).catch(error => { if (error instanceof TaskAuthorizationError && error.requestId) requestId = error.requestId; });
  const result = await owner.recordDecisionAndGrant(requestId, { ...input, approved: input.approved ?? true, restoreEpoch: request.restoreEpoch });
  return result.grant!;
}
