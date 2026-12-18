import request from 'supertest';
import { createApp } from '../../app';
import { setupTestApp, teardownTestApp } from '../helpers';

beforeAll(setupTestApp);
afterAll(teardownTestApp);

describe('"Did you mean" in errors', () => {
  const original = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = original;
  });

  // A misspelt field, and a misspelt input field sent in variables
  const messagesIn = async (environment: string) => {
    process.env.NODE_ENV = environment;
    const { app, server } = await createApp();
    try {
      const send = async (body: object) =>
        (await request(app).post('/graphql').send(body)).body.errors.map(
          (error: { message: string }) => error.message
        );
      return [
        await send({ query: '{ budgt { id } }' }),
        await send({
          query: 'mutation ($input: RegisterInput!) { registerAndLogin(input: $input) { token } }',
          variables: { input: { emal: 'a@example.com' } }
        })
      ].map(messages => messages.join(' '));
    } finally {
      await server.stop();
    }
  };

  it('is left out in production, so errors never name parts of the schema', async () => {
    const messages = await messagesIn('production');
    expect(messages[0]).toContain('Cannot query field "budgt"');
    expect(messages[1]).toContain('"emal"');
    for (const message of messages) expect(message).not.toContain('Did you mean');
  });

  it('is kept in development, where it helps', async () => {
    for (const message of await messagesIn('development'))
      expect(message).toContain('Did you mean');
  });
});
