'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import { useTranslations } from 'next-intl'
import { Comment, Video, Prisma } from '@prisma/client'
import { apiPost, apiDelete } from '@/lib/api-client'
import { secondsToTimecode, timecodeToSeconds } from '@/lib/timecode'
import { AnnotationData } from '@/types/annotations'
import { logError } from '@/lib/logging'

type CommentWithReplies = Comment & {
  replies?: Comment[]
}

interface PendingAttachment {
  assetId: string
  videoId: string
  fileName: string
  fileSize: string
  fileType: string
  category: string
}

interface UseCommentManagementProps {
  projectId: string
  initialComments: CommentWithReplies[]
  videos: Video[]
  isPasswordProtected: boolean
  adminUser?: any
  recipients: Array<{ id: string; name: string | null; email: string | null }>
  restrictToLatestVersion: boolean
  shareToken?: string | null
  useAdminAuth?: boolean
  authenticatedEmail?: string | null
}

export function useCommentManagement({
  projectId,
  initialComments,
  videos,
  isPasswordProtected,
  adminUser = null,
  recipients,
  restrictToLatestVersion,
  shareToken = null,
  useAdminAuth = false,
  authenticatedEmail = null,
}: UseCommentManagementProps) {
  const t = useTranslations('comments')
  const [optimisticComments, setOptimisticComments] = useState<CommentWithReplies[]>([])
  const [newComment, setNewComment] = useState('')
  const [selectedTimestamp, setSelectedTimestamp] = useState<number | null>(null) // Internal: still use seconds for video player integration
  const [selectedVideoId, setSelectedVideoId] = useState<string | null>(null)
  const [hasAutoFilledTimestamp, setHasAutoFilledTimestamp] = useState(false)
  const [replyingToCommentId, setReplyingToCommentId] = useState<string | null>(null)
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([])
  const [attachmentError, setAttachmentError] = useState<string | null>(null)
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null)
  const [pendingAnnotation, setPendingAnnotation] = useState<AnnotationData | null>(null)
  const [selectedTimecodeEnd, setSelectedTimecodeEnd] = useState<string | null>(null)
  const attachmentUploadCountRef = useRef(0)
  const previousVideoIdRef = useRef<string | null>(null)

  const namedRecipients = recipients.filter(r => r.name && r.name.trim() !== '')

  // Auto-select recipient if authenticatedEmail is provided
  useEffect(() => {
    if (authenticatedEmail && recipients.length > 0) {
      const matchingRecipient = recipients.find(r => 
        r.email?.toLowerCase() === authenticatedEmail.toLowerCase()
      )
      
      if (matchingRecipient && matchingRecipient.name) {
        setNameSource('recipient')
        setSelectedRecipientId(matchingRecipient.id)
        setAuthorName(matchingRecipient.name)
        
        const storageKey = `comment-name-${projectId}`
        try {
          localStorage.setItem(storageKey, JSON.stringify({
            nameSource: 'recipient',
            selectedRecipientId: matchingRecipient.id,
            authorName: matchingRecipient.name
          }))
        } catch (error) {
          logError('Failed to save authenticated name:', error)
        }
      }
    }
  }, [authenticatedEmail, recipients, projectId])

  const storageKey = `comment-name-${projectId}`
  const [persistedName] = useState(() => {
    if (typeof window === 'undefined') return null
    try {
      const stored = localStorage.getItem(storageKey)
      return stored ? JSON.parse(stored) : null
    } catch {
      return null
    }
  })
  const [authorName, setAuthorName] = useState(persistedName?.authorName || '')
  const [nameSource, setNameSource] = useState<'recipient' | 'custom' | 'none'>(persistedName?.nameSource || 'none')
  const [selectedRecipientId, setSelectedRecipientId] = useState(persistedName?.selectedRecipientId || '')

  // Remove optimistic comments that have been confirmed by the server
  const activeOptimisticComments = optimisticComments.filter(oc => {
    if (oc.id.startsWith('temp-')) {
      const hasRealVersionTopLevel = initialComments.some(rc =>
        rc.content === oc.content &&
        rc.videoId === oc.videoId &&
        Math.abs(new Date(rc.createdAt).getTime() - new Date(oc.createdAt).getTime()) < 10000
      )

      const hasRealVersionInReplies = initialComments.some(rc =>
        rc.replies?.some((reply: any) =>
          reply.content === oc.content &&
          reply.videoId === oc.videoId &&
          Math.abs(new Date(reply.createdAt).getTime() - new Date(oc.createdAt).getTime()) < 10000
        )
      )

      return !hasRealVersionTopLevel && !hasRealVersionInReplies
    }

    // Keep non-temp comments (shouldn't happen, but safe fallback)
    return true
  })

  // Merge optimistic replies under parent comments
  const mergedComments = initialComments.map(comment => {
    const optimisticReplies = activeOptimisticComments.filter(oc => oc.parentId === comment.id)

    if (optimisticReplies.length > 0) {
      return {
        ...comment,
        replies: [...(comment.replies || []), ...optimisticReplies]
      }
    }
    return comment
  })

  const optimisticTopLevel = activeOptimisticComments.filter(oc => !oc.parentId)
  const comments = [...mergedComments, ...optimisticTopLevel]

  const cleanupAttachmentAsset = useCallback(async (attachment: PendingAttachment) => {
    try {
      if (shareToken) {
        await fetch(`/api/videos/${attachment.videoId}/client-assets?assetId=${attachment.assetId}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${shareToken}` },
        })
      } else if (useAdminAuth) {
        await apiDelete(`/api/videos/${attachment.videoId}/client-assets?assetId=${attachment.assetId}`)
      } else {
        await fetch(`/api/videos/${attachment.videoId}/client-assets?assetId=${attachment.assetId}`, {
          method: 'DELETE',
        })
      }
    } catch {
      // Best-effort cleanup only. Ignore errors for now.
    }
  }, [shareToken, useAdminAuth])

  // Auto-select first video when videos list changes (admin panel without player)
  useEffect(() => {
    if (videos.length > 0 && !selectedVideoId) {
      setSelectedVideoId(videos[0].id)
    }
  }, [videos, selectedVideoId])

  // Clear pending attachments when user switches to a different video context.
  useEffect(() => {
    const previousVideoId = previousVideoIdRef.current
    if (
      previousVideoId &&
      selectedVideoId &&
      selectedVideoId !== previousVideoId &&
      pendingAttachments.length > 0
    ) {
      const staleAttachments = pendingAttachments.filter(a => a.videoId !== selectedVideoId)
      if (staleAttachments.length > 0) {
        setPendingAttachments(prev => prev.filter(a => a.videoId === selectedVideoId))
        setAttachmentError(null)
        setAttachmentNotice('Attachments were cleared because you switched videos.')
        staleAttachments.forEach((attachment) => {
          void cleanupAttachmentAsset(attachment)
        })
      }
    }
    previousVideoIdRef.current = selectedVideoId
  }, [selectedVideoId, pendingAttachments, cleanupAttachmentAsset])

  // Ask the player for its selected video: videoChanged only reports later switches
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent('getSelectedVideoId', {
        detail: {
          callback: (videoId: string) => {
            if (videoId && videoId !== selectedVideoId) {
              setSelectedVideoId(videoId)
            }
          },
        },
      })
    )
  }, [selectedVideoId])

  // Listen for immediate video changes from VideoPlayer
  useEffect(() => {
    const handleVideoChange = (e: CustomEvent) => {
      const { videoId } = e.detail
      if (videoId && videoId !== selectedVideoId) {
        setSelectedVideoId(videoId)
      }
    }

    window.addEventListener('videoChanged', handleVideoChange as EventListener)
    return () => {
      window.removeEventListener('videoChanged', handleVideoChange as EventListener)
    }
  }, [selectedVideoId])

  // Shared helper: capture a timestamp + video for the comment input
  const captureTimestamp = useCallback((time: number, videoId: string) => {
    setSelectedTimestamp(time)
    setSelectedVideoId(videoId)
    setHasAutoFilledTimestamp(true)
  }, [])

  // Listen for annotationComplete event from drawing mode
  useEffect(() => {
    const handleAnnotationComplete = (e: CustomEvent) => {
      const { annotations, timecodeStart, timecodeEnd, videoId } = e.detail
      if (annotations) {
        setPendingAnnotation(annotations)
      }
      if (timecodeEnd) {
        setSelectedTimecodeEnd(timecodeEnd)
      }
      if (timecodeStart && videoId) {
        const video = videos.find(v => v.id === videoId)
        const fps = video?.fps || 24
        captureTimestamp(timecodeToSeconds(timecodeStart, fps), videoId)
      }
    }

    window.addEventListener('annotationComplete', handleAnnotationComplete as EventListener)
    return () => {
      window.removeEventListener('annotationComplete', handleAnnotationComplete as EventListener)
    }
  }, [videos, captureTimestamp])

  // Keep selectedTimestamp in sync when the user frame-steps while commenting
  useEffect(() => {
    const handleVideoTimeUpdated = (e: CustomEvent) => {
      const time = e.detail?.time
      const videoId = e.detail?.videoId

      if (typeof time !== 'number') return
      if (!videoId || videoId !== selectedVideoId) return
      if (!hasAutoFilledTimestamp || selectedTimestamp === null) return

      setSelectedTimestamp(time)
    }

    window.addEventListener('videoTimeUpdated', handleVideoTimeUpdated as EventListener)
    return () => {
      window.removeEventListener('videoTimeUpdated', handleVideoTimeUpdated as EventListener)
    }
  }, [hasAutoFilledTimestamp, selectedTimestamp, selectedVideoId])

  // Auto-fill timestamp when user starts typing
  const handleCommentChange = (value: string) => {
    setNewComment(value)
    setAttachmentError(null)

    if (value.length > 0 && !hasAutoFilledTimestamp && selectedTimestamp === null) {
      window.dispatchEvent(new CustomEvent('pauseVideoForComment'))

      window.dispatchEvent(
        new CustomEvent('getCurrentTime', {
          detail: { callback: captureTimestamp },
        })
      )
    }
  }

  const handleSubmitComment = () => {
    const attachmentsForVideo = pendingAttachments.filter(a => a.videoId === selectedVideoId)
    const hasAttachments = attachmentsForVideo.length > 0
    const hasAnnotations = !!pendingAnnotation

    if (!newComment.trim() && !hasAttachments && !hasAnnotations) return

    if (!selectedVideoId) {
      alert(t('selectVideoFirst'))
      return
    }

    if (useAdminAuth && !adminUser) {
      alert(t('adminSessionNotLoaded'))
      return
    }

    // Prevent anonymous comments when named recipients are available
    if (!useAdminAuth && isPasswordProtected && namedRecipients.length > 0 && nameSource === 'none') {
      alert(t('selectNameFirst'))
      return
    }

    const validatedVideoId: string = selectedVideoId
    setAttachmentError(null)
    setAttachmentNotice(null)

    if (restrictToLatestVersion) {
      const latestVideoVersion = videos.length > 0 ? Math.max(...videos.map(v => v.version)) : null
      const selectedVideo = videos.find(v => v.id === validatedVideoId)
      if (selectedVideo && selectedVideo.version !== latestVideoVersion) {
        alert(t('latestVersionOnly'))
        return
      }
    }

    let commentContent = newComment
    if (!commentContent.trim() && hasAttachments) {
      attachmentUploadCountRef.current += 1
      commentContent = `Attachments uploaded #${attachmentUploadCountRef.current}`
    } else if (!commentContent.trim() && hasAnnotations) {
      commentContent = 'Drawing annotation'
    }

    // OPTIMISTIC UPDATE
    const isInternalComment = useAdminAuth || !!adminUser
    const selectedVideo = videos.find(v => v.id === validatedVideoId)
    const fps = selectedVideo?.fps || 24 // Default to 24fps if not available
    const timecode = selectedTimestamp !== null ? secondsToTimecode(selectedTimestamp, fps) : '00:00:00:00'

    const optimisticComment: CommentWithReplies = {
      id: `temp-${Date.now()}`,
      projectId,
      videoId: validatedVideoId,
      videoVersion: videos.find(v => v.id === validatedVideoId)?.version || null,
      timecode,
      timecodeEnd: selectedTimecodeEnd || null,
      annotations: (pendingAnnotation as Prisma.JsonValue) || null,
      content: commentContent,
      authorName: isInternalComment
        ? (adminUser!.name || 'Admin')
        : (isPasswordProtected ? authorName : 'Client'),
      authorEmail: null,
      isInternal: isInternalComment,
      createdAt: new Date(),
      updatedAt: new Date(),
      parentId: replyingToCommentId,
      userId: null,
      replies: [],
    }

    setOptimisticComments(prev => [...prev, optimisticComment])

    // The draft as typed, put back if the request fails
    const commentText = newComment
    const commentTimestamp = selectedTimestamp
    const commentHadAutoFilledTimestamp = hasAutoFilledTimestamp
    const commentVideoId = validatedVideoId
    const commentParentId = replyingToCommentId
    const commentAnnotation = pendingAnnotation
    const commentTimecodeEnd = selectedTimecodeEnd
    setNewComment('')
    setSelectedTimestamp(null)
    // Keep selectedVideoId so user can post multiple comments
    setHasAutoFilledTimestamp(false)
    setReplyingToCommentId(null)
    setPendingAnnotation(null)
    setSelectedTimecodeEnd(null)
    const attachmentsForComment = pendingAttachments.filter(a => a.videoId === validatedVideoId)
    const commentAssetIds = attachmentsForComment.map(a => a.assetId)
    setPendingAttachments(prev => prev.filter(a => !commentAssetIds.includes(a.assetId)))

    const requestBody: any = {
      projectId,
      videoId: commentVideoId,
      timecode,
      content: commentContent,
      isInternal: isInternalComment,
    }

    if (commentAnnotation) {
      requestBody.annotations = commentAnnotation
    }
    if (commentTimecodeEnd) {
      requestBody.timecodeEnd = commentTimecodeEnd
    }

    if (isInternalComment) {
      requestBody.authorName = adminUser!.name || 'Admin'
    } else {
      if (authorName) requestBody.authorName = authorName
      if (nameSource === 'recipient' && selectedRecipientId) {
        requestBody.recipientId = selectedRecipientId
      }
    }

    if (commentParentId) {
      requestBody.parentId = commentParentId
    }

    if (commentAssetIds.length > 0) {
      requestBody.assetIds = commentAssetIds
    }

    const submitPromise = shareToken
      ? fetch('/api/comments', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${shareToken}`,
          },
          body: JSON.stringify(requestBody),
        }).then(async response => {
          if (!response.ok) {
            const err = await response.json().catch(() => ({}))
            throw new Error(err.error || 'Failed to submit comment')
          }
          return response.json() // Return the updated comments list
        })
      : useAdminAuth
      ? apiPost('/api/comments', requestBody)
      : Promise.reject(new Error('Authentication required to submit comment'))

    submitPromise
      .then((updatedComments) => {
        setOptimisticComments(prev => prev.filter(c => c.id !== optimisticComment.id))

        window.dispatchEvent(new CustomEvent('commentPosted', {
          detail: { comments: updatedComments }
        }))
      })
      .catch((error) => {
        setOptimisticComments(prev => prev.filter(c => c.id !== optimisticComment.id))
        setNewComment(commentText)
        setSelectedTimestamp(commentTimestamp)
        setHasAutoFilledTimestamp(commentHadAutoFilledTimestamp)
        setSelectedVideoId(commentVideoId)
        setReplyingToCommentId(commentParentId)
        setPendingAnnotation(commentAnnotation)
        setSelectedTimecodeEnd(commentTimecodeEnd)
        setAttachmentError(error instanceof Error ? error.message : 'Failed to submit comment')
        setPendingAttachments(prev => {
          const existingIds = new Set(prev.map(a => a.assetId))
          const toRestore = attachmentsForComment.filter(a => !existingIds.has(a.assetId))
          return toRestore.length > 0 ? [...prev, ...toRestore] : prev
        })
      })
  }

  const handleReply = (commentId: string, videoId: string) => {
    setReplyingToCommentId(commentId)
    setSelectedVideoId(videoId)
  }

  const handleCancelReply = () => {
    setReplyingToCommentId(null)
  }

  const handleClearTimestamp = () => {
    setSelectedTimestamp(null)
    setSelectedVideoId(null)
    setHasAutoFilledTimestamp(false)
    setSelectedTimecodeEnd(null)
  }

  const handleNameSourceChange = (source: 'recipient' | 'custom' | 'none', recipientId?: string) => {
    setNameSource(source)
    let newAuthorName = ''
    let newRecipientId = ''

    if (source === 'custom') {
      newAuthorName = ''
    } else if (source === 'none') {
      newAuthorName = ''
      newRecipientId = ''
    } else if (recipientId) {
      newRecipientId = recipientId
      const selected = namedRecipients.find(r => r.id === recipientId)
      newAuthorName = selected?.name || ''
    }

    setAuthorName(newAuthorName)
    setSelectedRecipientId(newRecipientId)

    try {
      localStorage.setItem(storageKey, JSON.stringify({
        nameSource: source,
        authorName: newAuthorName,
        selectedRecipientId: newRecipientId,
      }))
    } catch {
      // Ignore storage errors
    }
  }

  // Admin view only: the delete endpoint takes an admin session
  const handleDeleteComment = async (commentId: string) => {
    if (!useAdminAuth) return

    if (!confirm(t('deleteCommentConfirm'))) {
      return
    }

    try {
      await apiDelete(`/api/comments/${commentId}`)
      window.dispatchEvent(new CustomEvent('commentDeleted'))
    } catch (error) {
      const detail = error instanceof Error && error.message ? `: ${error.message}` : ''
      alert(`${t('failedToDeleteComment')}${detail}`)
    }
  }

  // Wrapper for setAuthorName that also persists to localStorage
  const handleAuthorNameChange = (name: string) => {
    setAuthorName(name)

    if (nameSource === 'custom') {
      try {
        localStorage.setItem(storageKey, JSON.stringify({
          nameSource,
          authorName: name,
          selectedRecipientId,
        }))
      } catch {
        // Ignore storage errors
      }
    }
  }

  const handleAttachmentAdded = (attachment: PendingAttachment) => {
    setAttachmentError(null)
    setAttachmentNotice(null)
    setPendingAttachments(prev => [...prev, attachment])
  }

  const handleRemoveAttachment = async (assetId: string) => {
    const attachment = pendingAttachments.find(a => a.assetId === assetId)
    setPendingAttachments(prev => prev.filter(a => a.assetId !== assetId))
    setAttachmentError(null)
    setAttachmentNotice(null)
    if (attachment) {
      await cleanupAttachmentAsset(attachment)
    }
  }

  const handleAttachmentErrorChange = (message: string | null) => {
    setAttachmentError(message)
    if (message) {
      setAttachmentNotice(null)
    }
  }

  const handleStartDrawing = () => {
    window.dispatchEvent(
      new CustomEvent('enterDrawingMode', {
        detail: { timecodeEnd: selectedTimecodeEnd },
      })
    )
  }

  const handleClearAnnotation = () => {
    setPendingAnnotation(null)
    window.dispatchEvent(new CustomEvent('annotationCleared'))
  }

  // Set end timecode from current video playback position
  const handleSetTimecodeEnd = () => {
    window.dispatchEvent(
      new CustomEvent('getCurrentTime', {
        detail: {
          callback: (time: number, videoId: string) => {
            if (videoId) {
              setSelectedVideoId(videoId)
            }
            const video = videos.find(v => v.id === (videoId || selectedVideoId))
            const fps = video?.fps || 24
            const timecode = secondsToTimecode(time, fps)
            setSelectedTimecodeEnd(timecode)
          },
        },
      })
    )
  }

  const handleClearTimecodeEnd = () => {
    setSelectedTimecodeEnd(null)
  }

  // Get FPS of currently selected video
  const selectedVideo = videos.find(v => v.id === selectedVideoId)
  const selectedVideoFps = selectedVideo?.fps || 24

  return {
    comments,
    newComment,
    selectedTimestamp,
    selectedTimecodeEnd,
    selectedVideoId,
    selectedVideoFps,
    replyingToCommentId,
    authorName,
    nameSource,
    selectedRecipientId,
    namedRecipients,
    isOtpAuthenticated: !!authenticatedEmail,
    pendingAttachments,
    attachmentError,
    attachmentNotice,
    pendingAnnotation: !!pendingAnnotation,
    handleCommentChange,
    handleSubmitComment,
    handleReply,
    handleCancelReply,
    handleClearTimestamp,
    handleDeleteComment,
    setAuthorName: handleAuthorNameChange,
    handleNameSourceChange,
    handleAttachmentAdded,
    handleRemoveAttachment,
    handleAttachmentErrorChange,
    handleStartDrawing,
    handleClearAnnotation,
    handleSetTimecodeEnd,
    handleClearTimecodeEnd,
  }
}
