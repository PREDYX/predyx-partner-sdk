/**
 * The partner API contract as code, generated from openapi/partner-api.v1.yaml
 * (`npm run schemas`): check a request before sending it, or an answer after receiving it.
 *
 *   import { checkResponse, responseChecker } from '@predyxcom/partner-sdk/contract';
 *   const predyx = new PredyxClient({ ..., onResponse: responseChecker('throw') });
 *
 * Separate entry point so the client itself stays small (the schemas are ~150 KB).
 */
import { PARTNER_REQUEST_OPERATIONS } from '../openapi/partner-request-schemas.ts';
import { PARTNER_RESPONSE_SCHEMAS } from '../openapi/partner-response-schemas.ts';
import { findOperation, validatePartnerRequest, validatePartnerResponse, type SchemaProblem } from '../openapi/partner-request-validator.ts';
import type { ResponseInfo } from './client.ts';

export type { RequestOperation, RequestSchema, SchemaProblem } from '../openapi/partner-request-validator.ts';
/** Every operation of the partner API (method, /v1 path template, path, query and body schemas). */
export { PARTNER_REQUEST_OPERATIONS } from '../openapi/partner-request-schemas.ts';

/** Problems of a request (method, /v1 path with query, parsed body); 'unknown_route' when the API has no such route. */
export function checkRequest(method: string, pathAndQuery: string, body?: unknown): SchemaProblem[] | 'unknown_route' {
  const [path, query = ''] = pathAndQuery.split('?', 2) as [string, string | undefined];
  const found = findOperation(PARTNER_REQUEST_OPERATIONS, method, path);
  if (!found) return 'unknown_route';
  return validatePartnerRequest(found.op, found.params, query, body);
}

/**
 * Problems of a 2xx answer against the documented answer for that route and status.
 * 'undocumented' when the route or the status is not in the document.
 */
export function checkResponse(method: string, pathAndQuery: string, status: number, body: unknown): SchemaProblem[] | 'undocumented' {
  const path = pathAndQuery.split('?', 1)[0]!;
  const found = findOperation(PARTNER_REQUEST_OPERATIONS, method, path);
  if (!found) return 'undocumented';
  const byStatus = PARTNER_RESPONSE_SCHEMAS[`${found.op.method} ${found.op.path}`];
  if (!byStatus || !(String(status) in byStatus)) return 'undocumented';
  const schema = byStatus[String(status)];
  return schema ? validatePartnerResponse(schema, body) : [];
}

/** Thrown by responseChecker('throw') when an answer does not match the contract. */
export class PredyxContractError extends Error {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly problems: SchemaProblem[] | 'undocumented';
  constructor(info: ResponseInfo, problems: SchemaProblem[] | 'undocumented') {
    const what = problems === 'undocumented' ? `status ${info.status} is not documented` : problems.map((p) => `${p.path || '/'} ${p.rule}`).join(', ');
    super(`Predyx answer for ${info.method} ${info.path} does not match the contract: ${what}`);
    this.name = 'PredyxContractError';
    this.method = info.method;
    this.path = info.path;
    this.status = info.status;
    this.problems = problems;
  }
}

/**
 * An `onResponse` hook for PredyxClient: 'throw' fails the call on a contract mismatch (tests),
 * 'warn' logs it and returns the answer (staging), or pass a function to collect mismatches.
 */
export function responseChecker(mode: 'throw' | 'warn' | ((error: PredyxContractError) => void)): (info: ResponseInfo) => void {
  return (info) => {
    const problems = checkResponse(info.method, info.path, info.status, info.body);
    if (problems !== 'undocumented' && problems.length === 0) return;
    const error = new PredyxContractError(info, problems);
    if (mode === 'throw') throw error;
    if (mode === 'warn') console.warn(error.message);
    else mode(error);
  };
}
