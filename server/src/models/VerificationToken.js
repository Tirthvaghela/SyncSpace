import mongoose from 'mongoose';
import { oneTimeTokenSchema } from './oneTimeToken.js';

export const VerificationToken = mongoose.model('VerificationToken', oneTimeTokenSchema());
