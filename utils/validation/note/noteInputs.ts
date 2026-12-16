import { z } from 'zod';
import { NOTE_REMINDER_DAYS } from '../../../constants/reminder';
import { isoDate, reminderDaysList } from '../common';

// The most a note can hold. The app shows notes as short cards with a counter at this limit.
export const NOTE_MAX_LENGTH = 200;

const noteBody = z
  .string()
  .trim()
  .min(1, 'Notes cannot be empty')
  .max(NOTE_MAX_LENGTH, `Notes must be ${NOTE_MAX_LENGTH} characters or fewer`);

// Loose, so fields without rules here (the colour, the repeat, the budget) come through parsing
// untouched

const noteFields = {
  date: isoDate.nullish(),
  remind: reminderDaysList(NOTE_REMINDER_DAYS).optional()
};

export const newNote = z.looseObject({ body: noteBody, ...noteFields });

export const noteInput = z.looseObject({ body: noteBody.optional(), ...noteFields });
