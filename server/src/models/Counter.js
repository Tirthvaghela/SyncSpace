import mongoose from 'mongoose';

const counterSchema = new mongoose.Schema({
  _id: { type: String, required: true }, // counter name
  seq: { type: Number, required: true, min: 0, validate: Number.isInteger },
}, { versionKey: false });

// Atomically increments and returns the next value, creating the counter at 1.
// Concurrent callers always get different values.
counterSchema.statics.next = async function next(name, { session } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const counter = await this.findOneAndUpdate(
        { _id: name },
        { $inc: { seq: 1 } },
        { returnDocument: 'after', upsert: true, session },
      );
      return counter.seq;
    } catch (error) {
      // Two first-time upserts can collide on _id; the second one simply tries again.
      if (error.code !== 11000 || attempt > 2) throw error;
    }
  }
};

export const Counter = mongoose.model('Counter', counterSchema);
