const express = require("express");
const chat = require("../services/chat/chat.service");

/** Chat app API, mounted at /chat (the app's API_URL is <server>/chat). */
const router = express.Router();

router.post("/api/auth/phone", chat.phoneLoginRemoved);
router.post("/api/auth/login", chat.phoneLoginRemoved);

router.use("/api", chat.chatAuth);

router.get("/api/bootstrap", chat.bootstrap);
router.post("/api/chats", chat.startChat);
router.post("/api/chats/:chatId/messages", chat.sendMessage);
router.patch("/api/chats/:chatId", chat.updateChat);
router.patch("/api/me", chat.updateMe);
router.post("/api/generator/use", chat.useGenerator);

router.post("/api/devices", chat.registerDevice);
router.get("/api/devices", chat.listDevices);
router.delete("/api/devices/:id", chat.logoutDevice);

router.get("/api/users", chat.ownerOnly, chat.listUsers);
router.post("/api/users", chat.ownerOnly, chat.createUser);
router.patch("/api/users/:id", chat.ownerOnly, chat.updateUser);
router.delete("/api/users/:id", chat.ownerOnly, chat.deleteUser);

module.exports = router;
