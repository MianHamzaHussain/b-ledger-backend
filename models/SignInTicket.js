import mongoose from 'mongoose';

/**
 * A sign-in that is half done: the password was right, the second step has not happened. Only the ticket's hash is
 * stored; Mongo's TTL index removes old ones.
 */
const SignInTicketSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.ObjectId, ref: 'User', required: true, index: true },
    purpose: { type: String, enum: ['code', 'setup'], required: true },
    hash: { type: String, required: true, unique: true },
    /** Setup only: the new secret, encrypted, until the person proves the app has it. */
    pendingSecret: { type: String },
    attempts: { type: Number, default: 0 },
    ip: { type: String },
    expiresAt: { type: Date, required: true }
  },
  { timestamps: true }
);

SignInTicketSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model('SignInTicket', SignInTicketSchema);
