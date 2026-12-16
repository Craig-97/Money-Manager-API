// npm run db:emails [-- --apply] [--live]
import '../env';
import mongoose from 'mongoose';
import { connectionString } from '../db/connectionString';
import { findEmailClashes, normalizeEmail } from '../utils/helpers/emailHelpers';

/*
 * Lists the accounts whose email is not already trimmed and lowercase, and the accounts whose emails
 * clash once lowercased. It only reports unless given --apply, and --apply refuses to change
 * anything while there are clashes, because those accounts have to be sorted out by hand first.
 *
 * It uses the dev database unless given --live, like the other scripts.
 */

const main = async () => {
  const apply = process.argv.includes('--apply');
  const live = process.argv.includes('--live');
  const { uri, variable } = connectionString({ live });

  const connection = await mongoose.createConnection(uri).asPromise();
  try {
    console.log(`Checking emails in "${connection.name}" (${variable})`);
    const users = connection.db!.collection<{ email: string }>('users');
    const all = await users.find({}, { projection: { email: 1 } }).toArray();

    const clashes = findEmailClashes(all);
    for (const { email, users: group } of clashes) {
      console.log(
        `Clash for ${email}: ${group.map(user => `${user._id} "${user.email}"`).join(', ')}`
      );
    }
    const toChange = all.filter(user => user.email !== normalizeEmail(user.email));
    console.log(
      `${all.length} account(s), ${toChange.length} to change, ${clashes.length} clash(es)`
    );

    if (!apply) {
      console.log('Dry run: nothing was written. Add --apply to rewrite the emails.');
      return;
    }
    if (clashes.length) {
      throw new Error('Nothing was changed: sort out the clashes above first, then run it again.');
    }
    for (const user of toChange) {
      await users.updateOne({ _id: user._id }, { $set: { email: normalizeEmail(user.email) } });
    }
    console.log(`Rewrote ${toChange.length} email(s)`);
  } finally {
    await connection.close();
  }
};

main().catch(error => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
