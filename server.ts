import './env';
import { connectOrExit } from './db/mongodb';
import { createApp } from './app';
import { logger } from './utils/logger';
import { checkSettings } from './settings';

const startServer = async () => {
  const { problems, warnings } = checkSettings();
  warnings.forEach(warning => logger.warn(warning));
  if (problems.length) {
    problems.forEach(problem => logger.fatal(problem));
    logger.fatal('Exiting: fix the settings above');
    process.exit(1);
  }

  const { httpServer } = await createApp();

  if (!(await connectOrExit())) return;

  const PORT = process.env.PORT || 4000;
  await new Promise<void>(resolve => httpServer.listen({ port: PORT }, resolve));
  logger.info({ port: PORT }, 'Server running');
};

void startServer();
