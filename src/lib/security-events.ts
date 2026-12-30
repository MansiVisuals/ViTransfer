type SecurityEventType =
  // Admin Login Events
  | 'ADMIN_PASSWORD_LOGIN_SUCCESS'
  | 'ADMIN_PASSWORD_LOGIN_FAILED'
  | 'ADMIN_PASSWORD_LOGIN_BLOCKED_PASSKEY_REQUIRED'
  | 'ADMIN_LOGIN_RATE_LIMIT_HIT'

  // Admin Password Reset Events
  | 'ADMIN_PASSWORD_RESET_REQUESTED'
  | 'ADMIN_PASSWORD_RESET_EMAIL_SENT'
  | 'ADMIN_PASSWORD_RESET_EMAIL_FAILED'
  | 'ADMIN_PASSWORD_RESET_UNKNOWN_EMAIL'
  | 'ADMIN_PASSWORD_RESET_TOKEN_INVALID'
  | 'ADMIN_PASSWORD_RESET_TOKEN_EXPIRED'
  | 'ADMIN_PASSWORD_RESET_COMPLETED'
  | 'ADMIN_PASSWORD_RESET_RATE_LIMIT_HIT'

  // Passkey Events
  | 'PASSKEY_REGISTERED'
  | 'PASSKEY_REGISTRATION_FAILED'
  | 'PASSKEY_LOGIN_SUCCESS'
  | 'PASSKEY_LOGIN_FAILED'
  | 'PASSKEY_DELETE_UNAUTHORIZED'
  | 'PASSKEY_DELETED'
  | 'PASSKEY_COUNTER_REGRESSION'

  // Device Code Auth Events (Workflow Integrations)
  | 'DEVICE_CODE_ISSUED'
  | 'DEVICE_CODE_AUTHORIZED'
  | 'DEVICE_CODE_AUTH_FAILED'
  | 'DEVICE_CODE_TOKEN_ISSUED'
  | 'DEVICE_CODE_RATE_LIMIT_HIT'

  // Share Page Password Events
  | 'PASSWORD_ACCESS'
  | 'PASSWORD_RATE_LIMIT_HIT'
  | 'FAILED_PASSWORD_ATTEMPT'
  | 'PASSWORD_LOCKOUT'

  // Share Page OTP Events
  | 'OTP_RATE_LIMIT_HIT'
  | 'OTP_SENT'
  | 'OTP_VERIFICATION_FAILED'
  | 'OTP_VERIFICATION_SUCCESS'
  | 'UNAUTHORIZED_OTP_REQUEST'
  | 'GUEST_ACCESS'

  // Client Portal Events
  | 'PORTAL_LINK_SENT'
  | 'PORTAL_LINK_VERIFIED'
  | 'PORTAL_LINK_DEVICE_MISMATCH'
  | 'PORTAL_LINK_RATE_LIMIT_HIT'
  | 'UNAUTHORIZED_PORTAL_REQUEST'
  | 'PORTAL_CLAIM_SUCCESS'
  | 'PORTAL_CLAIM_DENIED'

  // Video Access Events
  | 'HOTLINK_DETECTED'
  | 'HOTLINK_BLOCKED'
  | 'TOKEN_SESSION_MISMATCH'
  | 'SUSPICIOUS_ACTIVITY'
  | 'BLOCKED_IP_ATTEMPT'
  | 'RATE_LIMIT_HIT'

type SecurityEventSeverity = 'INFO' | 'WARNING' | 'CRITICAL'

interface SecurityEventMetadata {
  label: string
  description: string
  category: 'Admin Auth' | 'Passkey Auth' | 'Device Auth' | 'Share Auth' | 'Video Access' | 'Security'
  severity: SecurityEventSeverity
}

/**
 * Security event metadata for UI display
 */
const SECURITY_EVENT_METADATA: Record<SecurityEventType, SecurityEventMetadata> = {
  // Admin Login Events
  ADMIN_PASSWORD_LOGIN_SUCCESS: {
    label: 'Admin Basic Auth Login Success',
    description: 'Administrator successfully logged in using username/email and password.',
    category: 'Admin Auth',
    severity: 'INFO',
  },
  ADMIN_PASSWORD_LOGIN_FAILED: {
    label: 'Admin Basic Auth Login Failed',
    description: 'Failed administrator login attempt - incorrect username/email or password.',
    category: 'Admin Auth',
    severity: 'WARNING',
  },
  ADMIN_PASSWORD_LOGIN_BLOCKED_PASSKEY_REQUIRED: {
    label: 'Admin Password Login Blocked - Passkey Required',
    description: 'Password login attempt blocked because passkey authentication is configured for this account.',
    category: 'Admin Auth',
    severity: 'WARNING',
  },
  ADMIN_LOGIN_RATE_LIMIT_HIT: {
    label: 'Admin Login Rate Limited',
    description: 'Too many failed admin login attempts - account temporarily locked for security.',
    category: 'Admin Auth',
    severity: 'WARNING',
  },

  // Admin Password Reset Events
  ADMIN_PASSWORD_RESET_REQUESTED: {
    label: 'Admin Password Reset Requested',
    description: 'Administrator requested a password reset link via email.',
    category: 'Admin Auth',
    severity: 'INFO',
  },
  ADMIN_PASSWORD_RESET_EMAIL_SENT: {
    label: 'Admin Password Reset Email Sent',
    description: 'Password reset email successfully sent to administrator.',
    category: 'Admin Auth',
    severity: 'INFO',
  },
  ADMIN_PASSWORD_RESET_EMAIL_FAILED: {
    label: 'Admin Password Reset Email Failed',
    description: 'Failed to send password reset email - SMTP not configured or email delivery error.',
    category: 'Admin Auth',
    severity: 'WARNING',
  },
  ADMIN_PASSWORD_RESET_UNKNOWN_EMAIL: {
    label: 'Admin Password Reset Unknown Email',
    description: 'Password reset requested for unknown email address (no account found).',
    category: 'Admin Auth',
    severity: 'INFO',
  },
  ADMIN_PASSWORD_RESET_TOKEN_INVALID: {
    label: 'Admin Password Reset Invalid Token',
    description: 'Attempted to use invalid or malformed password reset token.',
    category: 'Admin Auth',
    severity: 'WARNING',
  },
  ADMIN_PASSWORD_RESET_TOKEN_EXPIRED: {
    label: 'Admin Password Reset Token Expired',
    description: 'Attempted to use expired password reset token (tokens expire after 30 minutes).',
    category: 'Admin Auth',
    severity: 'INFO',
  },
  ADMIN_PASSWORD_RESET_COMPLETED: {
    label: 'Admin Password Reset Completed',
    description: 'Administrator successfully completed password reset and all sessions were invalidated.',
    category: 'Admin Auth',
    severity: 'INFO',
  },
  ADMIN_PASSWORD_RESET_RATE_LIMIT_HIT: {
    label: 'Admin Password Reset Rate Limited',
    description: 'Too many password reset attempts - temporarily blocked for security.',
    category: 'Admin Auth',
    severity: 'WARNING',
  },

  // Passkey Events
  PASSKEY_REGISTERED: {
    label: 'Passkey Registered',
    description: 'New passkey (biometric or security key) successfully registered to user account.',
    category: 'Passkey Auth',
    severity: 'INFO',
  },
  PASSKEY_REGISTRATION_FAILED: {
    label: 'Passkey Registration Failed',
    description: 'Failed to register passkey - verification error or invalid credential.',
    category: 'Passkey Auth',
    severity: 'WARNING',
  },
  PASSKEY_LOGIN_SUCCESS: {
    label: 'Admin Passkey Auth Login Success',
    description: 'Administrator successfully authenticated using passkey (biometric or security key).',
    category: 'Admin Auth',
    severity: 'INFO',
  },
  PASSKEY_LOGIN_FAILED: {
    label: 'Admin Passkey Auth Login Failed',
    description: 'Admin passkey authentication failed - invalid credential, expired challenge, or verification error.',
    category: 'Admin Auth',
    severity: 'WARNING',
  },
  PASSKEY_DELETE_UNAUTHORIZED: {
    label: 'Unauthorized Passkey Deletion',
    description: 'Attempted to delete a passkey without proper authorization or ownership.',
    category: 'Passkey Auth',
    severity: 'WARNING',
  },
  PASSKEY_DELETED: {
    label: 'Passkey Deleted',
    description: 'Passkey credential successfully removed from user account.',
    category: 'Passkey Auth',
    severity: 'INFO',
  },
  PASSKEY_COUNTER_REGRESSION: {
    label: 'Passkey Counter Regression',
    description: 'Passkey signature counter did not increase. Possible authenticator clone or replay attack.',
    category: 'Passkey Auth',
    severity: 'CRITICAL',
  },

  // Device Code Auth Events (Workflow Integrations)
  DEVICE_CODE_ISSUED: {
    label: 'Device Code Issued',
    description: 'New device code issued for workflow integration (DaVinci Resolve or Premiere Pro plugin).',
    category: 'Device Auth',
    severity: 'INFO',
  },
  DEVICE_CODE_AUTHORIZED: {
    label: 'Device Code Authorized',
    description: 'User authorized a device code from a workflow integration plugin.',
    category: 'Device Auth',
    severity: 'INFO',
  },
  DEVICE_CODE_AUTH_FAILED: {
    label: 'Device Code Auth Failed',
    description: 'Failed device code authorization - invalid code, expired, or already used.',
    category: 'Device Auth',
    severity: 'WARNING',
  },
  DEVICE_CODE_TOKEN_ISSUED: {
    label: 'Device Code Token Issued',
    description: 'Access tokens issued to workflow integration after successful device code authorization.',
    category: 'Device Auth',
    severity: 'INFO',
  },
  DEVICE_CODE_RATE_LIMIT_HIT: {
    label: 'Device Code Rate Limited',
    description: 'Too many device code requests from integration - temporarily blocked.',
    category: 'Device Auth',
    severity: 'WARNING',
  },

  // Share Page Password Events
  PASSWORD_ACCESS: {
    label: 'Share Password Auth Login Success',
    description: 'Share page access granted after valid password authentication.',
    category: 'Share Auth',
    severity: 'INFO',
  },
  PASSWORD_RATE_LIMIT_HIT: {
    label: 'Share Password Auth Rate Limited',
    description: 'Too many failed share password attempts - temporarily blocked.',
    category: 'Share Auth',
    severity: 'WARNING',
  },
  FAILED_PASSWORD_ATTEMPT: {
    label: 'Share Password Auth Login Failed',
    description: 'Incorrect password entered for share page access.',
    category: 'Share Auth',
    severity: 'WARNING',
  },
  PASSWORD_LOCKOUT: {
    label: 'Share Password Auth Lockout',
    description: 'Share page password authentication locked due to excessive failed attempts.',
    category: 'Share Auth',
    severity: 'CRITICAL',
  },

  // Share Page OTP Events
  OTP_RATE_LIMIT_HIT: {
    label: 'Share OTP Auth Rate Limited',
    description: 'Too many failed OTP verification attempts for share page - temporarily blocked.',
    category: 'Share Auth',
    severity: 'WARNING',
  },
  OTP_SENT: {
    label: 'Share OTP Auth Code Sent',
    description: 'One-time password code sent to recipient email for share page authentication.',
    category: 'Share Auth',
    severity: 'INFO',
  },
  OTP_VERIFICATION_FAILED: {
    label: 'Share OTP Auth Failed',
    description: 'Incorrect or expired OTP code entered during share page authentication.',
    category: 'Share Auth',
    severity: 'WARNING',
  },
  OTP_VERIFICATION_SUCCESS: {
    label: 'Share OTP Auth Success',
    description: 'Share page access granted after valid OTP verification.',
    category: 'Share Auth',
    severity: 'INFO',
  },
  UNAUTHORIZED_OTP_REQUEST: {
    label: 'Unauthorized Share OTP Request',
    description: 'OTP code requested for email not authorized as project recipient.',
    category: 'Share Auth',
    severity: 'WARNING',
  },
  GUEST_ACCESS: {
    label: 'Share Guest Access Granted',
    description: 'Guest session created for share page with limited access.',
    category: 'Share Auth',
    severity: 'INFO',
  },

  // Client Portal Events
  PORTAL_LINK_SENT: {
    label: 'Client Portal Sign-In Link Sent',
    description: 'Sign-in link for the client portal sent to a recipient email.',
    category: 'Share Auth',
    severity: 'INFO',
  },
  PORTAL_LINK_VERIFIED: {
    label: 'Client Portal Sign-In Success',
    description: 'Client portal session created after a valid sign-in link was opened.',
    category: 'Share Auth',
    severity: 'INFO',
  },
  PORTAL_LINK_DEVICE_MISMATCH: {
    label: 'Client Portal Link Device Mismatch',
    description: 'Client portal sign-in link opened from a different network or browser than the one that requested it - link refused.',
    category: 'Share Auth',
    severity: 'WARNING',
  },
  PORTAL_LINK_RATE_LIMIT_HIT: {
    label: 'Client Portal Sign-In Rate Limited',
    description: 'Too many client portal sign-in link requests or verifications - temporarily blocked.',
    category: 'Share Auth',
    severity: 'WARNING',
  },
  UNAUTHORIZED_PORTAL_REQUEST: {
    label: 'Unauthorized Client Portal Request',
    description: 'Client portal sign-in link requested for an email that is not a recipient of any project.',
    category: 'Share Auth',
    severity: 'WARNING',
  },
  PORTAL_CLAIM_SUCCESS: {
    label: 'Client Portal Project Access Granted',
    description: 'Share page access granted to a signed-in client portal user who is a recipient of the project.',
    category: 'Share Auth',
    severity: 'INFO',
  },
  PORTAL_CLAIM_DENIED: {
    label: 'Client Portal Project Access Denied',
    description: 'Signed-in client portal user requested a project that is unavailable or that they are not a recipient of.',
    category: 'Share Auth',
    severity: 'WARNING',
  },

  // Video Access Events
  HOTLINK_DETECTED: {
    label: 'Hotlink Detected',
    description: 'Video accessed from external website - possible unauthorized embedding or sharing.',
    category: 'Video Access',
    severity: 'WARNING',
  },
  HOTLINK_BLOCKED: {
    label: 'Hotlink Blocked',
    description: 'Video access blocked due to strict hotlink protection - request came from unauthorized external domain.',
    category: 'Video Access',
    severity: 'CRITICAL',
  },
  TOKEN_SESSION_MISMATCH: {
    label: 'Token Session Mismatch',
    description: 'Video access token used from different session - security violation detected.',
    category: 'Video Access',
    severity: 'WARNING',
  },
  SUSPICIOUS_ACTIVITY: {
    label: 'Suspicious Activity',
    description: 'Unusually high request rate detected - possible automated scraping or abuse.',
    category: 'Video Access',
    severity: 'WARNING',
  },
  BLOCKED_IP_ATTEMPT: {
    label: 'Blocked IP Access Attempt',
    description: 'Access attempt from IP address on security blocklist.',
    category: 'Security',
    severity: 'CRITICAL',
  },
  RATE_LIMIT_HIT: {
    label: 'Rate Limit Exceeded',
    description: 'Request rate limit exceeded - too many requests in a short time period.',
    category: 'Security',
    severity: 'WARNING',
  },
}

/**
 * Format security event type for display
 */
export function formatSecurityEventType(type: string): string {
  const metadata = SECURITY_EVENT_METADATA[type as SecurityEventType]
  return metadata?.label || type.split('_').map(word =>
    word.charAt(0) + word.slice(1).toLowerCase()
  ).join(' ')
}

/**
 * Get security event description
 */
export function getSecurityEventDescription(type: string): string {
  const metadata = SECURITY_EVENT_METADATA[type as SecurityEventType]
  return metadata?.description || 'No description available.'
}

/**
 * Get security event category
 */
export function getSecurityEventCategory(type: string): string {
  const metadata = SECURITY_EVENT_METADATA[type as SecurityEventType]
  return metadata?.category || 'Unknown'
}

/**
 * Format IP address for display
 */
export function formatIpAddress(ip: string | undefined): string {
  return ip || 'Unknown'
}

/**
 * Format session ID for display (truncate)
 */
export function formatSessionId(sessionId: string | undefined): string {
  if (!sessionId) return 'None'
  return sessionId.length > 16 ? `${sessionId.substring(0, 16)}...` : sessionId
}