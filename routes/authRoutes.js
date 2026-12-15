const express = require("express");
const router = express.Router();
const { login } = require("../src/services/auth/login.service");
const {
  requestMinigenLogin,
  getPendingMinigenCode,
  verifyMinigenLogin,
} = require("../src/services/auth/minigenLogin.service");
const authMiddleware = require("../middleware/authMiddleware");
const legacyRouter = require("./authLegacy.routes");
const {
  getMinigenPoints,
  deductMinigenPoints,
  registerMinigenPushToken,
} = require("../src/services/auth/minigenPoints.service");

router.post("/login", login);
router.post("/auth/minigen/login-request", requestMinigenLogin);
router.get("/auth/minigen/pending-code", authMiddleware, getPendingMinigenCode);
router.post("/auth/minigen/verify-login", verifyMinigenLogin);
router.get("/user/minigen-points", authMiddleware, getMinigenPoints);
router.post("/minigen/deduct-points", authMiddleware, deductMinigenPoints);
router.post("/minigen/generate-chats", authMiddleware, require("../src/services/minigenChat.service").generateChats);
router.post("/minigen/assistant", authMiddleware, require("../src/services/minigenAssistant.service").assistant);
router.put("/user/minigen-push-token", authMiddleware, registerMinigenPushToken);
router.use(legacyRouter);

module.exports = router;
