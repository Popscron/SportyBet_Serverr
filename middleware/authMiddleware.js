const jwt = require("jsonwebtoken");
const User = require("../models/user");
const Device = require("../models/Device");
const { jwtSecret } = require("../src/config/auth.config");

const authMiddleware = async (req, res, next) => {
  const token = req.header("Authorization")?.replace("Bearer ", "");
  if (!token) return res.status(401).json({ error: "Access denied. No token provided." });

  try {
    const decoded = jwt.verify(token, jwtSecret);
    const user = await User.findById(decoded.id).lean();

    if (!user) {
      return res.status(401).json({ error: "Session expired. Please log in again." });
    }

    // A device can still be explicitly deactivated, but logging in on another
    // device never invalidates an active session.
    const deviceId = req.header("X-Device-Id");
    if (deviceId) {
      const device = await Device.findOne({ userId: user._id, deviceId }).lean();
      if (device && !device.isActive) {
        return res.status(401).json({
          error: "This device has been logged out. Please log in again.",
          deviceLoggedOut: true,
        });
      }
      if (device) {
        Device.updateOne({ _id: device._id }, { $set: { lastLoginAt: new Date() } }).exec();
      }
    }

    req.user = user;
    req.user.id = user._id; // Ensure id is available
    next();
  } catch (error) {
    res.status(401).json({ error: "Invalid token" });
  }
};

module.exports = authMiddleware;
