const mongoose = require("mongoose");

/**
 * Chat (WhatsApp-style) profile for a SportyBet user. Created the first time the
 * user opens the chat app, or when an admin adds their SportyBet number.
 */
const chatProfileSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    name: { type: String, default: "" },
    avatar: { type: String, default: "" },
    about: { type: String, default: "Hey there! I am using WhatsApp." },
    note: { type: String, default: "" },
    status: { type: String, enum: ["active", "suspended"], default: "active" },
    lastSeen: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

module.exports = mongoose.models.ChatProfile || mongoose.model("ChatProfile", chatProfileSchema);
