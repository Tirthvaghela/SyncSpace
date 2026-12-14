import mongoose from 'mongoose';
import { oneTimeTokenSchema } from './oneTimeToken.js';

export const PasswordResetToken = mongoose.model('PasswordResetToken', oneTimeTokenSchema());
