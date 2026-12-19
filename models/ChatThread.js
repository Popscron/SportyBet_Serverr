const mongoose = require("mongoose");

/** Per-member state of a chat (unread count, pinned, muted...). */
const memberSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    unreadCount: { type: Number, default: 0 },
    pinned: { type: Boolean, default: false },
    muted: { type: Boolean, default: false },
    favourite: { type: Boolean, default: false },
    archived: { type: Boolean, default: false },
    clearedAt: { type: Date, default: null },
  },
  { _id: false }
);

const chatThreadSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ["direct", "group"], default: "direct" },
    members: { type: [memberSchema], default: [] },
    name: { type: String, default: "" },
    avatar: { type: String, default: "" },
    community: { type: Boolean, default: false },
    pinnedMessage: { type: String, default: "" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    /** Sorted pair of user ids for direct chats, so each pair has one chat. */
    directKey: { type: String, default: undefined },
    lastMessageAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

chatThreadSchema.index({ "members.userId": 1, lastMessageAt: -1 });
chatThreadSchema.index({ directKey: 1 }, { unique: true, sparse: true });

module.exports = mongoose.models.ChatThread || mongoose.model("ChatThread", chatThreadSchema);
