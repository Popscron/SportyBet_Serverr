const mongoose = require("mongoose");

/** A device signed in to the chat app ("Linked devices"). Revoked sessions are rejected. */
const chatSessionSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    name: { type: String, default: "Phone" },
    kind: { type: String, enum: ["phone", "tablet", "desktop", "browser"], default: "phone" },
    platform: { type: String, default: "" },
    deviceId: { type: String, default: "" },
    revoked: { type: Boolean, default: false },
    lastActiveAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

chatSessionSchema.index({ userId: 1, revoked: 1 });

module.exports = mongoose.models.ChatSession || mongoose.model("ChatSession", chatSessionSchema);
