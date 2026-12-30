import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireApiAdmin } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'


// GET /api/clients/search - Search clients for autocomplete
export async function GET(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const clientsMessages = messages?.clients || {}

  // 1. AUTHENTICATION
  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  // 2. RATE LIMITING
  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 120,
    message: clientsMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
  }, 'clients-search')
  if (rateLimitResult) return rateLimitResult

  // 3. BUSINESS LOGIC
  try {
    const { searchParams } = new URL(request.url)
    const query = searchParams.get('q')?.toLowerCase() || ''
    const type = searchParams.get('type') || 'all' // 'company', 'contact', or 'all'

    if (!query || query.length < 1) {
      return NextResponse.json({ companies: [], contacts: [] })
    }

    const [companies, contacts] = await Promise.all([
      type === 'all' || type === 'company'
        ? prisma.clientCompany.findMany({
            where: {
              name: { contains: query, mode: 'insensitive' }
            },
            include: {
              _count: { select: { contacts: true } }
            },
            take: 10,
            orderBy: { name: 'asc' }
          })
        : [],
      type === 'all' || type === 'contact'
        ? prisma.clientContact.findMany({
            where: {
              OR: [
                { name: { contains: query, mode: 'insensitive' } },
                { email: { contains: query, mode: 'insensitive' } }
              ]
            },
            include: {
              company: true
            },
            take: 10,
            orderBy: { name: 'asc' }
          })
        : [],
    ])

    return NextResponse.json({
      companies: companies.map(c => ({
        id: c.id,
        name: c.name,
        contactCount: c._count.contacts
      })),
      contacts: contacts.map(c => ({
        id: c.id,
        name: c.name,
        email: c.email,
        companyId: c.companyId,
        companyName: c.company.name
      }))
    })
  } catch (error) {
    logError('Failed to search clients:', error)
    return NextResponse.json({ error: clientsMessages.failedToSearchClients || 'Failed to search clients' }, { status: 500 })
  }
}
