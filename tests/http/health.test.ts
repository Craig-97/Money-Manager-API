import mongoose from 'mongoose';
import { agent, setupTestApp, teardownTestApp } from '../helpers';
import { connectOrExit } from '../../db/mongodb';

beforeAll(setupTestApp);
afterAll(teardownTestApp);

describe('GET /health', () => {
  it('answers 200 with no sign-in while the database is up', async () => {
    const res = await agent().get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('answers 503 when the database connection is down, then recovers', async () => {
    const uri = process.env.MONGO_TEST_URI as string;
    const dbName = mongoose.connection.name;
    await mongoose.disconnect();
    const down = await agent().get('/health');
    expect(down.status).toBe(503);
    expect(down.body).toEqual({ ok: false });

    await mongoose.connect(uri, { dbName, runtimeAdapters: { os: require('os') } });
    expect((await agent().get('/health')).status).toBe(200);
  });
});

describe('connectOrExit', () => {
  it('exits with a failure code when the connection fails', async () => {
    const exit = jest.fn();
    const result = await connectOrExit(() => Promise.reject(new Error('no database')), exit);
    expect(exit).toHaveBeenCalledWith(1);
    expect(result).toBe(false);
  });

  it('carries on when the connection works', async () => {
    const exit = jest.fn();
    expect(await connectOrExit(() => Promise.resolve(), exit)).toBe(true);
    expect(exit).not.toHaveBeenCalled();
  });
});
