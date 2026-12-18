import type { Request } from 'express';
import { isValidObjectId, type Types } from 'mongoose';
import { NoteRepeat } from '../../constants/note/noteRepeat';
import { checkAuth, checkBudgetAccess } from '../../middleware/isAuth';
import { Note } from '../../models/note/Note';
import { IN_USE, RecurringPayment } from '../../models/payment/RecurringPayment';
import type { CreateNoteInput, UpdateNoteInput } from '../../types/note/noteTypes';
import {
  NOTE_NOT_FOUND,
  NOTE_PAYMENT_NOT_FOUND,
  NOTE_REPEAT_NEEDS_PAYMENT,
  NOTE_DELETE_FAILED,
  NOTE_EXISTS,
  isDuplicateKey,
  ownDocumentOrThrow,
  parseInput,
  newNote,
  noteInput
} from '../../utils';

// A note can only be about a payment on its own budget
const checkNotePayment = async (
  payment: string | null | undefined,
  budget: Types.ObjectId | string
) => {
  if (!payment) return;
  if (
    !isValidObjectId(payment) ||
    !(await RecurringPayment.exists({ _id: payment, budget, ...IN_USE }))
  ) {
    throw NOTE_PAYMENT_NOT_FOUND(payment);
  }
};

// Repeating with a payment needs one linked
const checkRepeat = (note: { repeat?: string | null; payment?: unknown }) => {
  if (note.repeat === NoteRepeat.WITH_PAYMENT && !note.payment) throw NOTE_REPEAT_NEEDS_PAYMENT();
};

// Saves a note, answering a clash with another note's text. The unique index finds it, so two
// requests for one text at the same moment are caught too.
const saveNote = async (note: InstanceType<typeof Note>) => {
  try {
    return await note.save();
  } catch (error) {
    if (isDuplicateKey(error, 'body')) throw NOTE_EXISTS(note.body ?? '');
    throw error;
  }
};

const createNote = async (_: unknown, { input }: { input: CreateNoteInput }, req: Request) => {
  checkAuth(req);
  const { budgetId, ...note } = parseInput(newNote, input);
  await checkBudgetAccess(budgetId, req);

  await checkNotePayment(note.payment, budgetId);
  checkRepeat(note);

  const createdNote = await saveNote(new Note({ ...note, budget: budgetId }));

  return { note: createdNote, success: true };
};

const updateNote = async (
  _: unknown,
  { id, input }: { id: string; input: UpdateNoteInput },
  req: Request
) => {
  checkAuth(req);
  const currentNote = await ownDocumentOrThrow(Note, { id, req, notFound: NOTE_NOT_FOUND });
  // A note saved when the limit was higher keeps its text: only a body that changes has to fit
  const { body, ...others } = input;
  input = parseInput(noteInput, body?.trim() === currentNote.body ? others : input);
  await checkNotePayment(input.payment, currentNote.budget);
  checkRepeat({
    repeat: input.repeat ?? currentNote.repeat,
    payment: input.payment !== undefined ? input.payment : currentNote.payment
  });

  Object.assign(currentNote, input).increment();
  await saveNote(currentNote);

  return { note: currentNote, success: true };
};

const deleteNote = async (_: unknown, { id }: { id: string }, req: Request) => {
  checkAuth(req);
  await ownDocumentOrThrow(Note, { id, req, notFound: NOTE_NOT_FOUND });

  const response = await Note.deleteOne({ _id: id });
  if (response.deletedCount !== 1) {
    throw NOTE_DELETE_FAILED();
  }

  return { success: true, deletedCount: 1, ids: [id] };
};

export const noteResolvers = {
  Mutation: {
    createNote,
    updateNote,
    deleteNote
  }
};
