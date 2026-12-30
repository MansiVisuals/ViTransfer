import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { rateLimit } from '@/lib/rate-limit'
import { requireApiAdmin } from '@/lib/auth'
import { cancelCommentNotification } from '@/lib/comment-helpers'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
export const runtime = 'nodejs'

// Prevent static generation for this route
export const dynamic = 'force-dynamic'

// DELETE /api/comments/[id] - Delete a comment (admin only)
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const commentsMessages = messages?.comments || {}
  const shareMessages = messages?.share || {}

  // Authentication - admin only
  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  // Rate limiting to prevent abuse
  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 20,
    message: shareMessages.tooManyRequestsGeneric || 'Too many requests. Please slow down.'
  }, 'comments-delete')

  if (rateLimitResult) {
    return rateLimitResult
  }

  try {
    const { id } = await params

    const existingComment = await prisma.comment.findUnique({
      where: { id },
      select: { id: true },
    })

    if (!existingComment) {
      return NextResponse.json(
        { error: commentsMessages.commentNotFound || 'Comment not found' },
        { status: 404 }
      )
    }

    // Replies are deleted with their parent, so they are collected for the same cleanup
    const commentIds = [id]
    const seen = new Set(commentIds)
    let parents = [id]
    while (parents.length > 0) {
      const replies = await prisma.comment.findMany({
        where: { parentId: { in: parents } },
        select: { id: true },
      })
      parents = replies.map(reply => reply.id).filter(replyId => !seen.has(replyId))
      for (const replyId of parents) {
        seen.add(replyId)
        commentIds.push(replyId)
      }
    }

    // Cancel any pending notifications for these comments
    for (const commentId of commentIds) {
      await cancelCommentNotification(commentId)
    }

    // Delete the comment and its replies (cascade)
    await prisma.comment.delete({
      where: { id },
    })

    // Return success - client will refresh to get updated comments
    return NextResponse.json({ success: true })
  } catch (error) {
    logError('Error deleting comment:', error)
    return NextResponse.json({ error: commentsMessages.failedToDeleteComment || 'Failed to delete comment' }, { status: 500 })
  }
}
