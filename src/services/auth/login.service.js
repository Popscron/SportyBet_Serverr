const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const User = require("../../../models/user");
const UserDeactivation = require("../../../models/UserDeactivation");
const Device = require("../../../models/Device");
const { getSubscriptionInfo, getEntitlements } = require("./subscription.helper");
const { normalizeSubscriptionTier } = require("../../constants/subscriptionTiers");
const { jwtSecret } = require("../../config/auth.config");

/**
 * Device tracking + JWT issuance shared by normal login and MiniGen verify-login.
 */
async function finalizeLogin(user, deviceInfo, req, res) {
  let isMinigenDevice = false;

  if (deviceInfo && typeof deviceInfo === "object" && deviceInfo !== null) {
    try {
      const deviceData = {
        userId: user._id,
        deviceId: deviceInfo?.deviceId || req.ip,
        deviceName: deviceInfo?.deviceName || "Unknown Device",
        modelName:
          deviceInfo?.modelName || deviceInfo?.deviceName || "Unknown Model",
        modelId: deviceInfo?.modelId || null,
        deviceType: deviceInfo?.deviceType || "unknown",
        platform: deviceInfo?.platform || "Unknown",
        osVersion: deviceInfo?.osVersion || null,
        appVersion: deviceInfo?.appVersion || null,
        ipAddress: req.ip,
        location: deviceInfo?.location || null,
        lastLoginAt: new Date(),
      };

      console.log(`[Login] Device data received:`, {
        deviceId: deviceData.deviceId,
        deviceName: deviceData.deviceName,
        modelName: deviceData.modelName,
        platform: deviceData.platform,
      });

      isMinigenDevice = deviceData.deviceType === "minigen";

      let existingDevice = await Device.findOne({
        userId: user._id,
        deviceId: deviceData.deviceId,
      });

      console.log(
        `[Login] Device lookup by deviceId (${deviceData.deviceId}):`,
        existingDevice ? "Found" : "Not found"
      );

      if (existingDevice) {
        const updateData = {
          lastLoginAt: new Date(),
          loginCount: existingDevice.loginCount + 1,
          isActive: true,
          deviceName: deviceData.deviceName,
          modelName:
            deviceData.modelName || deviceData.deviceName || "Unknown Model",
          modelId: deviceData.modelId || existingDevice.modelId || null,
          deviceType: deviceData.deviceType,
          platform: deviceData.platform,
          osVersion: deviceData.osVersion,
          appVersion: deviceData.appVersion,
          ipAddress: deviceData.ipAddress,
          location: deviceData.location,
        };

        console.log(
          `[Login] Updating device ${existingDevice._id} with modelName: ${updateData.modelName}`
        );
        const updatedDevice = await Device.findByIdAndUpdate(
          existingDevice._id,
          updateData,
          { new: true }
        );
        console.log(
          `[Login] Device updated successfully. New modelName: ${updatedDevice?.modelName}`
        );
      } else {
        await Device.create({ ...deviceData, isActive: true, loginCount: 1 });
        console.log(`[Login] New device created: ${deviceData.deviceId}`);
      }
    } catch (deviceError) {
      console.error("Device tracking error:", deviceError);
    }
  }

  const token = jwt.sign(
    { id: user._id, email: user.email, ...(isMinigenDevice ? { minigen: true } : {}) },
    jwtSecret,
    { expiresIn: "7d" }
  );

  const subscription = normalizeSubscriptionTier(user.subscription, user);
  const entitlements = getEntitlements({ ...user, subscription });

  return res.status(200).json({
    success: true,
    message: "Login successful",
    token,
    isDefaultPassword: user.isDefaultPassword || false,
    entitlements,
      user: {
        _id: user._id,
        name: user.name,
        email: user.email,
        username: user.username,
        mobileNumber: user.mobileNumber,
        role: user.role,
        subscription,
        expiry: user.expiry,
        allowedGames: subscription === "Premium Plus" ? user.allowedGames : undefined,
        isDefaultPassword: user.isDefaultPassword || false,
        entitlements,
        minigenPoints: Math.round((user.minigenPoints ?? 0) * 10) / 10,
      },
  });
}

/**
 * POST /api/login — device tracking and JWT issuance (Games vs Premium).
 * Initial user lookup uses .lean() for a lighter hot path (plain object + password hash).
 */
async function login(req, res) {
  const { identifier, password, deviceInfo } = req.body;

  if (!identifier || !password) {
    return res
      .status(400)
      .json({ success: false, message: "Both fields are required" });
  }

  try {
    const user = await User.findOne({
      $or: [
        { email: identifier },
        { username: identifier },
        { mobileNumber: identifier },
      ],
    }).lean();

    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res
        .status(401)
        .json({ success: false, message: "Invalid credentials" });
    }

    if (user.accountStatus === "Hold") {
      return res.status(403).json({
        success: false,
        message:
          "Your account is pending admin approval. Please wait for approval before logging in.",
        requiresApproval: true,
        accountStatus: "Hold",
      });
    }

    const deactivationRecord = await UserDeactivation.findOne({
      userId: user._id,
    });
    if (deactivationRecord && deactivationRecord.isDeactivated) {
      return res.status(403).json({
        success: false,
        message:
          "Account is deactivated. Please reactivate your account to continue.",
        isDeactivated: true,
        remainingDays: deactivationRecord.remainingSubscriptionDays,
      });
    }

    return finalizeLogin(user, deviceInfo, req, res);
  } catch (err) {
    console.error("Login error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
}

module.exports = { login, finalizeLogin };
