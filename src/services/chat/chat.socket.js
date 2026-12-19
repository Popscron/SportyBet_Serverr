/**
 * Live chat events (socket.io), namespace "/chat":
 *   message:new      — a message arrived in one of your chats
 *   session:revoked  — a device was logged out from "Linked devices"
 * Each signed-in user joins the room "u:<userId>".
 */
const jwt = require("jsonwebtoken");
const { jwtSecret } = require("../../config/auth.config");

let chatNamespace = null;

function attachChatSocket(httpServer) {
  let Server;
  try {
    ({ Server } = require("socket.io"));
  } catch {
    console.warn("socket.io is not installed — live chat updates are off (run npm install).");
    return null;
  }
  const io = new Server(httpServer, { cors: { origin: "*" } });
  chatNamespace = io.of("/chat");

  chatNamespace.use((socket, next) => {
    try {
      const decoded = jwt.verify(String(socket.handshake.auth?.token || ""), jwtSecret);
      socket.data.userId = String(decoded.id);
      next();
    } catch {
      next(new Error("unauthorized"));
    }
  });

  chatNamespace.on("connection", (socket) => {
    socket.join(`u:${socket.data.userId}`);
  });
  return io;
}

function emitToUsers(userIds, event, payload) {
  if (!chatNamespace) return;
  for (const id of userIds || []) chatNamespace.to(`u:${id}`).emit(event, payload);
}

module.exports = { attachChatSocket, emitToUsers };
