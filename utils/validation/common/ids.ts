import { isObjectIdOrHexString } from 'mongoose';
import { z } from 'zod';

// The id of a payment, account or record. Anything else would fail inside a database query, which
// looks like a fault on our side, so it's refused up front with a message that says what's wrong.
export const objectId = z.string().refine(isObjectIdOrHexString, 'That is not a valid id');

// A list of those
export const objectIds = z.array(objectId);
