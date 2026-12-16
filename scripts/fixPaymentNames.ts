// npm run db:payment-names [-- --apply] [--live]
import '../env';
import mongoose from 'mongoose';
import { connectionString } from '../db/connectionString';
import { fixDuplicatePaymentNames } from '../utils/helpers/paymentNameHelpers';

/*
 * Lists the payments that share a name with an earlier payment in the same budget, whatever the
 * case, and the name each would be given ("Gym (2)"). Payments are unique by name in a budget, but
 * ones saved before that was enforced can clash, which stops the unique indexes being built. It
 * only reports unless given --apply. Run it before deploying the API that adds the indexes.
 *
 * It uses the dev database unless given --live, like the other scripts.
 */

const main = async () => {
  const apply = process.argv.includes('--apply');
  const live = process.argv.includes('--live');
  const { uri, variable } = connectionString({ live });

  const connection = await mongoose.createConnection(uri).asPromise();
  try {
    console.log(`Checking payment names in "${connection.name}" (${variable})`);
    const { total, renames } = await fixDuplicatePaymentNames(connection.db!, { apply });
    for (const { payment, to } of renames) {
      console.log(`Budget ${payment.budget}: "${payment.name}" (${payment._id}) becomes "${to}"`);
    }
    console.log(`${total} payment(s), ${renames.length} to rename`);
    console.log(
      apply
        ? `Renamed ${renames.length} payment(s)`
        : 'Dry run: nothing was written. Add --apply to rename them.'
    );
  } finally {
    await connection.close();
  }
};

main().catch(error => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
