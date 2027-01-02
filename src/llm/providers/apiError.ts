/**
 * Builds the Error for a failed chat request.
 *
 * A 404 about the model gets an actionable message instead of the gateway's
 * nested JSON. A 404 that does not mention a model (wrong base URL, missing
 * route) keeps the raw form, so it is not misreported.
 */
export function llmApiError(label: string, status: number, body: string, model: string): Error {
  const raw = `${label} API error: ${status} ${body}`;
  const missingModel = status === 404
    && /deploymentnotfound|model_not_found|model[\s\S]*(not[ _]found|does not exist)|not[ _]found[\s\S]*model/i.test(body);
  if (!missingModel) {
    return new Error(raw);
  }
  return new Error(
    `Model not found: "${model}" is not available on this endpoint (${label} API error: 404). `
    + 'Choose another model in Settings: check ado-code.llmModel and any per-mode override in ado-code.llmModeConfigs.',
  );
}
