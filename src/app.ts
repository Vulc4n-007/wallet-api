import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyError, FastifyServerOptions } from 'fastify';
import type { Database } from './db.js';
import { accountBody, deposit, failure, MAX_BALANCE, mutate, transfer } from './wallet.js';

// ajv-formats also accepts urn:uuid: identifiers, which PostgreSQL does not.
const uuid = { type: 'string', format: 'uuid', minLength: 36, maxLength: 36 };
const amount = { type: 'string', pattern: '^[1-9][0-9]{0,18}$' };
const accountParams = {
  type: 'object', additionalProperties: false, required: ['id'], properties: { id: uuid },
};
const headers = {
  type: 'object',
  properties: { 'idempotency-key': { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,128}$' } },
};
type KeyHeader = { 'idempotency-key'?: string };

export function buildApp(pool: Database, options: Pick<FastifyServerOptions, 'logger'> = {}) {
  const app = Fastify({
    ...options,
    bodyLimit: 16_384,
    requestTimeout: 15_000,
    connectionTimeout: 15_000,
    http: { headersTimeout: 15_000, connectionsCheckingInterval: 1_000 },
    // Reject invalid values instead of silently coercing numbers or removing fields.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, useDefaults: false } },
  });

  const onPoolError = (error: Error) => app.log.error({ err: error }, 'Idle database connection failed');
  let closing = false;
  app.addHook('preClose', async () => { closing = true; });
  app.addHook('onSend', async (_request, reply, payload) => {
    // A request active when shutdown starts must not leave a keep-alive socket
    // behind after it completes, delaying shutdown beyond the container grace.
    if (closing) reply.header('connection', 'close');
    return payload;
  });
  pool.on('error', onPoolError);
  app.addHook('onClose', async () => {
    await pool.end();
    pool.off('error', onPoolError);
  });

  app.setErrorHandler<FastifyError>((error, request, reply) => {
    if (error.validation || (error.statusCode && error.statusCode >= 400 && error.statusCode < 500)) {
      const result = failure(error.statusCode ?? 400, 'INVALID_REQUEST', error.validation ? 'Request validation failed.' : error.message);
      return reply.code(result.status).send(result.body);
    }
    request.log.error({ err: error }, 'Request failed');
    const code = (error as { code?: string }).code;
    const unavailable = code === '55P03' || code === '57014' || code === '40P01'
      || code === '40001' || code === 'ECONNREFUSED' || code === 'ECONNRESET'
      || code === '57P01' || code === '57P02' || code === '57P03' || code === '53300'
      || code === 'ETIMEDOUT' || code === 'EPIPE' || code?.startsWith('08')
      // pg-pool and broken sockets sometimes supply a message without a code.
      || ['timeout exceeded when trying to connect', 'Connection terminated unexpectedly',
        'Connection terminated due to connection timeout'].includes(error.message);
    const result = unavailable
      ? failure(503, 'SERVICE_UNAVAILABLE', 'Database temporarily unavailable. Retry with the same idempotency key.')
      : failure(500, 'INTERNAL_ERROR', 'An unexpected error occurred.');
    return reply.code(result.status).send(result.body);
  });
  app.setNotFoundHandler((_request, reply) => {
    const result = failure(404, 'NOT_FOUND', 'Route does not exist.');
    return reply.code(result.status).send(result.body);
  });

  app.get('/health', async () => {
    await pool.query('SELECT 1');
    return { status: 'ok' };
  });

  app.post('/accounts', {
    schema: { body: { type: 'object', additionalProperties: false, properties: {} } },
    preValidation: async (request) => {
      if (request.body === undefined) request.body = {};
    },
  }, async (_request, reply) => {
    const { rows: [account] } = await pool.query<{ id: string; balance_paise: string }>(
      'INSERT INTO accounts (id) VALUES ($1) RETURNING id, balance_paise', [randomUUID()],
    );
    if (!account) throw new Error('Account was not created');
    return reply.code(201).send(accountBody(account));
  });

  app.get<{ Params: { id: string } }>('/accounts/:id/balance', {
    schema: { params: accountParams },
  }, async (request, reply) => {
    const { rows: [account] } = await pool.query<{ id: string; balance_paise: string }>(
      'SELECT id, balance_paise FROM accounts WHERE id = $1', [request.params.id],
    );
    if (!account) {
      const result = failure(404, 'ACCOUNT_NOT_FOUND', 'Account does not exist.');
      return reply.code(result.status).send(result.body);
    }
    return accountBody(account);
  });

  app.post<{ Params: { id: string }; Body: { amountPaise: string }; Headers: KeyHeader }>(
    '/accounts/:id/deposits',
    { schema: {
      params: accountParams, headers,
      body: { type: 'object', additionalProperties: false, required: ['amountPaise'], properties: { amountPaise: amount } },
    } },
    async (request, reply) => {
      const amountPaise = BigInt(request.body.amountPaise);
      if (amountPaise > MAX_BALANCE) {
        const result = failure(400, 'INVALID_AMOUNT', 'Amount exceeds the maximum supported balance.');
        return reply.code(result.status).send(result.body);
      }
      const id = request.params.id.toLowerCase();
      const result = await mutate(pool, id, 'deposit', request.headers['idempotency-key'],
        { accountId: id, amountPaise: amountPaise.toString() },
        (client) => deposit(client, id, amountPaise));
      return reply.code(result.status).send(result.body);
    },
  );

  app.post<{
    Body: { fromAccountId: string; toAccountId: string; amountPaise: string }; Headers: KeyHeader;
  }>('/transfers', {
    schema: { headers, body: {
      type: 'object', additionalProperties: false,
      required: ['fromAccountId', 'toAccountId', 'amountPaise'],
      properties: { fromAccountId: uuid, toAccountId: uuid, amountPaise: amount },
    } },
  }, async (request, reply) => {
    const from = request.body.fromAccountId.toLowerCase();
    const to = request.body.toAccountId.toLowerCase();
    const amountPaise = BigInt(request.body.amountPaise);
    if (from === to || amountPaise > MAX_BALANCE) {
      const result = failure(400, 'INVALID_TRANSFER', from === to
        ? 'Source and destination must be different accounts.' : 'Amount exceeds the maximum supported balance.');
      return reply.code(result.status).send(result.body);
    }
    const result = await mutate(pool, from, 'transfer', request.headers['idempotency-key'],
      { fromAccountId: from, toAccountId: to, amountPaise: amountPaise.toString() },
      (client) => transfer(client, from, to, amountPaise));
    return reply.code(result.status).send(result.body);
  });

  return app;
}
