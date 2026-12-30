/**
 * Order video group names for the share page: groups still in review first,
 * approved groups after, alphabetical within each.
 */
export function sortVideoGroupNames(videosByName: Record<string, any[]>): string[] {
  const forReview: string[] = []
  const approved: string[] = []

  Object.keys(videosByName).forEach(name => {
    const hasApprovedVideo = videosByName[name].some((v: any) => v.approved === true)
    if (hasApprovedVideo) {
      approved.push(name)
    } else {
      forReview.push(name)
    }
  })

  forReview.sort((a, b) => a.localeCompare(b))
  approved.sort((a, b) => a.localeCompare(b))

  return [...forReview, ...approved]
}

/** Whether every video group (the versions sharing a name) has an approved version. */
export function everyVideoGroupApproved(videos: Array<{ name: string; approved: boolean }>): boolean {
  const approvedNames = new Set(videos.filter(video => video.approved).map(video => video.name))
  return videos.every(video => approvedNames.has(video.name))
}
