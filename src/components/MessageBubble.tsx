'use client'

import { memo } from 'react'
import { useTranslations } from 'next-intl'
import { Comment } from '@prisma/client'
import { Clock, Trash2, Brush } from 'lucide-react'
import DOMPurify from 'isomorphic-dompurify'
import { InitialsAvatar } from '@/components/InitialsAvatar'
import CommentAttachments from './CommentAttachments'

type CommentWithReplies = Comment & {
  replies?: Comment[]
}

interface MessageBubbleProps {
  comment: CommentWithReplies
  isReply: boolean
  onReply?: () => void
  onSeekToTimecode?: (timecode: string, videoId: string, videoVersion: number | null) => void
  onDelete?: () => void
  formatMessageTime: (date: Date) => string
  commentsDisabled: boolean
  sequenceNumber?: number
  replies?: Comment[]
  onDeleteReply?: (replyId: string) => void
  timestampLabel?: string | null
  timecodeEndLabel?: string | null
  hasAnnotation?: boolean
  shareToken?: string | null
}

/**
 * Sanitize HTML content for display
 * Defense in depth: Even though content is sanitized on backend,
 * we sanitize again on frontend for extra security
 */
function sanitizeContent(content: string): string {
  return DOMPurify.sanitize(content, {
    ALLOWED_TAGS: ['b', 'i', 'em', 'strong', 'a', 'p', 'br', 'ul', 'ol', 'li'],
    ALLOWED_ATTR: ['href', 'target', 'rel'],
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):)/i, // Only allow https://, http://, mailto: URLs
    ALLOW_DATA_ATTR: false,
    FORCE_BODY: true, // Parse content as body to prevent context-breaking attacks
  })
}

// Memoized on the content string: the list re-renders on every keystroke in the comment box
const CommentHtml = memo(function CommentHtml({ content, className }: { content: string; className: string }) {
  return <div className={className} dangerouslySetInnerHTML={{ __html: sanitizeContent(content) }} />
})

export default function MessageBubble({
  comment,
  isReply,
  onReply,
  onSeekToTimecode,
  onDelete,
  formatMessageTime,
  commentsDisabled,
  sequenceNumber,
  replies,
  onDeleteReply,
  timestampLabel,
  timecodeEndLabel,
  hasAnnotation,
  shareToken,
}: MessageBubbleProps) {
  const t = useTranslations('comments')

  // Get effective author name for color generation
  // For internal comments without authorName, fall back to user.name or user.email
  const effectiveAuthorName = comment.authorName ||
    (comment.isInternal && (comment as any).user ?
      ((comment as any).user.name || (comment as any).user.email) :
      null)

  const handleTimestampClick = () => {
    if (comment.timecode && onSeekToTimecode) {
      onSeekToTimecode(comment.timecode, comment.videoId, comment.videoVersion)
    }
  }

  const threadReplies = !isReply && replies && replies.length > 0 ? replies : []
  const hasReplies = threadReplies.length > 0

  return (
    <div className="w-full" id={`comment-${comment.id}`}>
      <div className="bg-card border border-border/50 rounded-lg p-4 shadow-elevation-sm relative">
        {hasReplies && (
          <div className="absolute left-9 top-12 bottom-10 w-px bg-border/50" aria-hidden="true" />
        )}

        <div className="grid grid-cols-[40px_1fr] gap-x-3 gap-y-6 items-start">
          <div className="flex justify-center">
            <InitialsAvatar name={effectiveAuthorName} size="md" isInternal={comment.isInternal ?? false} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 mb-1 min-w-0">
              <span className="text-base font-semibold text-foreground truncate">
                {effectiveAuthorName || t('anonymous')}
              </span>
              <span className="ml-auto text-sm text-muted-foreground flex-shrink-0">
                {formatMessageTime(comment.createdAt)}
              </span>
            </div>

            {!isReply && timestampLabel && (
              <div className="flex items-center gap-1.5 mb-1.5">
                <button
                  type="button"
                  onClick={handleTimestampClick}
                  className="inline-flex items-center gap-1 rounded-md bg-warning-visible px-2 py-0.5 text-xs font-semibold text-warning hover:opacity-90 transition-opacity"
                  title={t('seekToTimecode')}
                >
                  <Clock className="w-3 h-3" />
                  <span className="font-mono">
                    {timestampLabel}{timecodeEndLabel ? ` \u2192 ${timecodeEndLabel}` : ''}
                  </span>
                </button>
                {hasAnnotation && (
                  <span className="inline-flex items-center rounded-md bg-blue-500/10 px-1.5 py-0.5 text-blue-600 dark:text-blue-400" title={t('hasAnnotation')}>
                    <Brush className="w-3.5 h-3.5" />
                  </span>
                )}
              </div>
            )}

            <div className="text-base text-foreground whitespace-pre-wrap break-words leading-relaxed">
              <CommentHtml content={comment.content} className="[&>p]:m-0" />
            </div>

            {(comment as any).assets && (comment as any).assets.length > 0 && (
              <CommentAttachments
                assets={(comment as any).assets}
                videoId={comment.videoId}
                shareToken={shareToken}
              />
            )}

            <div className="mt-4 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                {!isReply && !commentsDisabled && onReply && (
                  <button
                    onClick={onReply}
                    className="text-sm text-muted-foreground hover:text-foreground transition-colors font-medium"
                  >
                    {t('reply')}
                  </button>
                )}
                {onDelete && (
                  <button
                    onClick={onDelete}
                    className="text-sm text-muted-foreground hover:text-destructive transition-colors font-medium flex items-center gap-1"
                    title={t('deleteComment')}
                  >
                    <Trash2 className="w-4 h-4" />
                    {t('deleteComment')}
                  </button>
                )}
              </div>
              {typeof sequenceNumber === 'number' && sequenceNumber > 0 && (
                <span className="text-sm text-muted-foreground">
                  #{sequenceNumber}
                </span>
              )}
            </div>
          </div>

          {threadReplies.map((reply) => {
            const replyEffectiveName = reply.authorName ||
              (reply.isInternal && (reply as any).user ?
                ((reply as any).user.name || (reply as any).user.email) :
                null)

            return (
              <div key={reply.id} className="contents">
                <div className="flex justify-center">
                  <InitialsAvatar name={replyEffectiveName} size="md" isInternal={reply.isInternal ?? false} />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 mb-2 min-w-0">
                    <span className="text-base font-semibold text-foreground truncate">
                      {replyEffectiveName || t('anonymous')}
                    </span>
                    <span className="text-sm text-muted-foreground flex-shrink-0">
                      {formatMessageTime(reply.createdAt)}
                    </span>
                    {onDeleteReply && (
                      <button
                        onClick={() => onDeleteReply(reply.id)}
                        className="ml-auto text-muted-foreground hover:text-destructive transition-colors"
                        title={t('deleteReply')}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                  <CommentHtml
                    content={reply.content}
                    className="text-base text-foreground whitespace-pre-wrap break-words leading-relaxed [&>p]:m-0"
                  />
                  {(reply as any).assets && (reply as any).assets.length > 0 && (
                    <CommentAttachments
                      assets={(reply as any).assets}
                      videoId={reply.videoId}
                      shareToken={shareToken}
                    />
                  )}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
