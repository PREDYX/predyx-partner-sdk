import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { diffDocuments } from '../scripts/openapi-diff.ts';

type Json = Record<string, any>;
const here = dirname(fileURLToPath(import.meta.url));
const load = (): Json => parse(readFileSync(resolve(here, '../openapi/partner-api.v1.yaml'), 'utf8'));
const breaking = (base: Json, head: Json) => diffDocuments(base, head).filter((f) => f.level === 'breaking').map((f) => `${f.where}: ${f.what}`);

describe('OpenAPI breaking-change check', () => {
  it('the document compared with itself has no findings', () => {
    assert.deepEqual(diffDocuments(load(), load()), []);
  });

  it('a removed operation and a removed success status are breaking', () => {
    const head = load();
    delete head.paths['/v1/balance'].get;
    delete head.paths['/v1/trades'].post.responses['201'];
    const b = breaking(load(), head);
    assert.ok(b.includes('GET /v1/balance: operation removed'), b.join('\n'));
    assert.ok(b.includes('POST /v1/trades 201: success status removed'), b.join('\n'));
  });

  it('request: a new required field, a removed field, a removed enum value, a tighter limit', () => {
    const head = load();
    const trade = head.components.schemas.TradeRequest;
    trade.required.push('maxSlippageBps');
    delete trade.properties.shares;
    head.components.schemas.Side.enum = ['buy'];
    head.components.schemas.CreateUserRequest.properties.displayName.maxLength = 20;
    const b = breaking(load(), head);
    assert.ok(b.some((x) => /POST \/v1\/trades body\.maxSlippageBps: field is now required/.test(x)), b.join('\n'));
    assert.ok(b.some((x) => /POST \/v1\/trades body\.shares: field no longer accepted/.test(x)), b.join('\n'));
    assert.ok(b.some((x) => /body\.side: enum values no longer accepted: sell/.test(x)), b.join('\n'));
    assert.ok(b.some((x) => /POST \/v1\/users body\.displayName: maxLength tightened to 20/.test(x)), b.join('\n'));
  });

  it('request: a new required query parameter is breaking, a new optional one is not', () => {
    const head = load();
    head.paths['/v1/markets'].get.parameters.push({ name: 'region', in: 'query', required: true, schema: { type: 'string' } });
    head.paths['/v1/markets'].get.parameters.push({ name: 'sort', in: 'query', schema: { type: 'string' } });
    const b = breaking(load(), head);
    assert.deepEqual(b, ['GET /v1/markets query:region: new required parameter']);
  });

  it('response: a removed field, an optional field, a changed type are breaking; a new field is not', () => {
    const head = load();
    const market = head.components.schemas.PartnerMarket;
    const [first, second] = market.required as string[];
    delete market.properties[first!];
    market.required = (market.required as string[]).filter((r: string) => r !== second && r !== first);
    head.components.schemas.PartnerBalance.properties.availableSats = { type: 'integer' };
    head.components.schemas.PartnerBalance.properties.brandNew = { type: 'string' };
    const b = breaking(load(), head);
    assert.ok(b.some((x) => x.includes(`GET /v1/markets/{marketId} 200.${first}: field removed from the answer`)), b.join('\n'));
    assert.ok(b.some((x) => x.includes(`GET /v1/markets/{marketId} 200.${second}: field is no longer always present`)), b.join('\n'));
    assert.ok(b.some((x) => x.includes('GET /v1/balance 200.availableSats: type changed')), b.join('\n'));
    assert.ok(!b.some((x) => x.includes('brandNew')));
  });

  it('new operations and new optional request fields are not breaking', () => {
    const head = load();
    head.paths['/v1/markets/{marketId}/insights'] = { get: { responses: { '200': { description: 'x' } } } };
    head.components.schemas.TradeRequest.properties.note = { type: 'string' };
    assert.deepEqual(breaking(load(), head), []);
  });
});
