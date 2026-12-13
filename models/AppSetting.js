import mongoose from 'mongoose';

/** One app-wide setting group per `key` (today only `security`). */
const AppSettingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    requireTwoStep: { type: Boolean, default: false },
    changedBy: { type: mongoose.Schema.ObjectId, ref: 'User' },
    changedAt: { type: Date }
  },
  { timestamps: true }
);

export default mongoose.model('AppSetting', AppSettingSchema);
