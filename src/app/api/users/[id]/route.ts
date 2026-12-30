import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireApiAdmin } from '@/lib/auth'
import { hashPassword, validatePassword, verifyPassword } from '@/lib/encryption'
import { revokeAllUserTokens } from '@/lib/token-revocation'
import { invalidateAdminSessions } from '@/lib/session-invalidation'
import { rateLimit } from '@/lib/rate-limit'
import { safeParseBody, validateRequest, updateUserProfileSchema } from '@/lib/validation'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'

export const runtime = 'nodejs'



export const dynamic = 'force-dynamic'

// GET /api/users/[id] - Get user by ID
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const usersMessages = messages?.users || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 60,
    message: usersMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
  }, 'user-read')

  if (rateLimitResult) {
    return rateLimitResult
  }

  try {
    const { id } = await params
    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        username: true,
        name: true,
        role: true,
        createdAt: true,
        updatedAt: true,
      },
    })

    if (!user) {
      return NextResponse.json(
        { error: usersMessages.userNotFound || 'User not found' },
        { status: 404 }
      )
    }

    return NextResponse.json({ user })
  } catch (error) {
    logError('Error fetching user:', error)
    // SECURITY: Generic message
    return NextResponse.json(
      { error: usersMessages.unableToProcessRequest || 'Unable to process request' },
      { status: 500 }
    )
  }
}

// PATCH /api/users/[id] - Update user
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const usersMessages = messages?.users || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 30,
    message: usersMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
  }, 'user-update')

  if (rateLimitResult) {
    return rateLimitResult
  }

  try {
    const { id } = await params
    const parsed = await safeParseBody(request)
    if (!parsed.success) return parsed.response
    const { email, username, name, password, oldPassword } = parsed.data ?? {}

    const existing = await prisma.user.findUnique({
      where: { id },
      select: { email: true, username: true, name: true, password: true },
    })

    if (!existing) {
      return NextResponse.json(
        { error: usersMessages.userNotFound || 'User not found' },
        { status: 404 }
      )
    }

    const updateData: any = {}

    // Only values that differ from the stored ones are validated, so an account whose
    // stored email or username predates these rules can still be edited.
    const changed: { email?: unknown; username?: unknown; name?: unknown } = {}

    if (email !== undefined && email !== existing.email) {
      changed.email = email
    }

    if (username !== undefined && (username || null) !== (existing.username || null)) {
      // An empty username is stored as null, which is not unique-checked.
      if (username) changed.username = username
      else updateData.username = null
    }

    if (name !== undefined && (name || null) !== (existing.name || null)) {
      if (name) changed.name = name
      else updateData.name = null
    }

    const validation = validateRequest(updateUserProfileSchema, changed)
    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error, details: validation.details },
        { status: 400 }
      )
    }
    const profile = validation.data

    if (profile.email !== undefined) {
      const existingUser = await prisma.user.findFirst({
        where: {
          email: profile.email,
          NOT: { id },
        },
        select: { id: true },
      })

      if (existingUser) {
        return NextResponse.json(
          { error: usersMessages.emailAlreadyTaken || 'Email already taken' },
          { status: 409 }
        )
      }

      updateData.email = profile.email
    }

    if (profile.username !== undefined) {
      const existingUsername = await prisma.user.findFirst({
        where: {
          username: profile.username,
          NOT: { id },
        },
        select: { id: true },
      })

      if (existingUsername) {
        return NextResponse.json(
          { error: usersMessages.usernameAlreadyTaken || 'Username already taken' },
          { status: 409 }
        )
      }

      updateData.username = profile.username
    }

    if (profile.name !== undefined) {
      updateData.name = profile.name
    }

    let passwordChanged = false

    const newPassword = typeof password === 'string' ? password : ''
    const oldPasswordStr = typeof oldPassword === 'string' ? oldPassword : ''

    if (newPassword) {
      const passwordValidation = validatePassword(newPassword)
      if (!passwordValidation.isValid) {
        return NextResponse.json(
          { error: usersMessages.passwordDoesNotMeetRequirements || 'Password does not meet requirements', details: passwordValidation.errors },
          { status: 400 }
        )
      }

      // SECURITY: Verify old password before allowing password change.
      // Not 401: the client treats that as an expired session and logs out.
      const isOldPasswordValid = await verifyPassword(oldPasswordStr, existing.password)
      if (!isOldPasswordValid) {
        return NextResponse.json(
          { error: usersMessages.currentPasswordIncorrect || 'Current password is incorrect' },
          { status: 400 }
        )
      }

      updateData.password = await hashPassword(newPassword)
      passwordChanged = true
    }

    const user = await prisma.user.update({
      where: { id },
      data: updateData,
      select: {
        id: true,
        email: true,
        username: true,
        name: true,
        role: true,
        createdAt: true,
        updatedAt: true,
      },
    })

    // SECURITY: Handle session invalidation for sensitive changes
    let securityMessage = ''

    if (passwordChanged) {
      await revokeAllUserTokens(user.id)
      securityMessage = usersMessages.allSessionsInvalidatedUserMustLoginAgain || 'All sessions have been invalidated - user will need to log in again.'
    }

    return NextResponse.json({
      user,
      message: securityMessage || usersMessages.userUpdatedSuccessfully || 'User updated successfully'
    })
  } catch (error) {
    logError('Error updating user:', error)
    // SECURITY: Generic message
    return NextResponse.json(
      { error: usersMessages.operationFailed || 'Operation failed' },
      { status: 500 }
    )
  }
}

// DELETE /api/users/[id] - Delete user
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const usersMessages = messages?.users || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 30,
    message: usersMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
  }, 'user-delete')

  if (rateLimitResult) {
    return rateLimitResult
  }

  try {
    const { id } = await params
    const currentUser = authResult

    if (currentUser.id === id) {
      return NextResponse.json(
        { error: usersMessages.cannotDeleteOwnAccount || 'Cannot delete your own account' },
        { status: 400 }
      )
    }

    const user = await prisma.user.findUnique({
      where: { id },
      select: { id: true },
    })

    if (!user) {
      return NextResponse.json(
        { error: usersMessages.userNotFound || 'User not found' },
        { status: 404 }
      )
    }

    // Invalidate all sessions before deletion so active tokens are revoked immediately
    await invalidateAdminSessions(id)

    // Project.createdById is a required reference, so their projects move to the deleting admin.
    await prisma.$transaction([
      prisma.project.updateMany({
        where: { createdById: id },
        data: { createdById: currentUser.id },
      }),
      prisma.user.delete({
        where: { id },
      }),
    ])

    return NextResponse.json({ success: true })
  } catch (error) {
    logError('Error deleting user:', error)
    // SECURITY: Generic message
    return NextResponse.json(
      { error: usersMessages.operationFailed || 'Operation failed' },
      { status: 500 }
    )
  }
}
