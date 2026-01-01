import { prisma } from './prisma'
import { sendEmail, replaceTemplateVariables, addUnsubscribeLine, isUnsubscribed } from './email'
import { getActiveSMTPAccount } from './email'

// Get random delay between 30-120 seconds (in milliseconds)
export function getRandomDelay(): number {
  return Math.floor(Math.random() * (120 - 30 + 1) + 30) * 1000
}

// Process a single email job
export async function processEmailJob(jobId: string) {
  const job = await prisma.jobQueue.findUnique({
    where: { id: jobId },
    include: {
      campaign: {
        include: {
          template: true,
        },
      },
    },
  })

  if (!job) {
    return
  }

  const lead = await prisma.lead.findUnique({
    where: { id: job.leadId },
  })

  if (!lead) {
    return
  }

  if (!job || job.status !== 'pending') {
    return
  }

  // Check if campaign is still running
  if (job.campaign.status !== 'running') {
    await prisma.jobQueue.update({
      where: { id: jobId },
      data: { status: 'failed', errorMessage: 'Campaign not running' },
    })
    return
  }

  // Check if lead is unsubscribed
  const unsubscribed = await isUnsubscribed(lead.email)
  if (unsubscribed) {
    await prisma.jobQueue.update({
      where: { id: jobId },
      data: { status: 'failed', errorMessage: 'Lead unsubscribed' },
    })
    return
  }

  // Update job status to processing
  await prisma.jobQueue.update({
    where: { id: jobId },
    data: { status: 'processing', processedAt: new Date() },
  })

  try {
    // Get SMTP account
    const smtpAccount = await getActiveSMTPAccount()

    // Prepare template variables
    const variables = {
      company: lead.company || '',
      email: lead.email || '',
      city: lead.city || '',
      country: lead.country || '',
      industry: lead.industry || '',
      website: lead.website || '',
    }

    // Replace variables in subject and body
    const subject = replaceTemplateVariables(job.campaign.template.subject, variables)
    let body = replaceTemplateVariables(job.campaign.template.body, variables)
    
    // Add unsubscribe line
    body = addUnsubscribeLine(body)

    // Send email
    const emailInfo = await sendEmail(
      lead.email,
      subject,
      body,
      smtpAccount.id
    )

    // Update lead status
    await prisma.lead.update({
      where: { id: lead.id },
      data: {
        status: 'sent',
        emailSentAt: new Date(),
      },
    })

    // Create email log
    await prisma.emailLog.create({
      data: {
        leadId: lead.id,
        campaignId: job.campaignId,
        templateId: job.campaign.templateId,
        smtpAccountId: smtpAccount.id,
        toEmail: lead.email,
        subject,
        status: 'sent',
        smtpResponse: JSON.stringify(emailInfo),
        isFollowUp: job.type === 'followup',
      },
    })

    // Update campaign stats
    await prisma.campaign.update({
      where: { id: job.campaignId },
      data: {
        totalSent: { increment: 1 },
      },
    })

    // Update campaign lead status
    const campaignLead = await prisma.campaignLead.findFirst({
      where: {
        campaignId: job.campaignId,
        leadId: job.leadId,
      },
    })

    if (campaignLead) {
      await prisma.campaignLead.update({
        where: { id: campaignLead.id },
        data: { status: 'sent', sentAt: new Date() },
      })
    }

    // Mark job as completed
    await prisma.jobQueue.update({
      where: { id: jobId },
      data: { status: 'completed' },
    })
  } catch (error: any) {
    console.error(`Error processing job ${jobId}:`, error)

    // Update job with error
    await prisma.jobQueue.update({
      where: { id: jobId },
      data: {
        status: 'failed',
        errorMessage: error.message || 'Unknown error',
        retryCount: { increment: 1 },
      },
    })

    // Create failed email log
    await prisma.emailLog.create({
      data: {
        leadId: lead.id,
        campaignId: job.campaignId,
        templateId: job.campaign.templateId,
        toEmail: lead.email,
        subject: job.campaign.template.subject,
        status: 'failed',
        errorMessage: error.message || 'Unknown error',
      },
    })

    // Check bounce rate
    await checkBounceRate(job.campaignId)
  }
}

// Check bounce rate and pause campaign if > 5%
async function checkBounceRate(campaignId: string) {
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
  })

  if (!campaign || campaign.totalSent === 0) {
    return
  }

  const bounceRate = (campaign.totalBounces / campaign.totalSent) * 100

  if (bounceRate > 5) {
    await prisma.campaign.update({
      where: { id: campaignId },
      data: {
        status: 'paused',
        pausedAt: new Date(),
      },
    })
    console.log(`Campaign ${campaignId} paused due to high bounce rate: ${bounceRate.toFixed(2)}%`)
  }
}

// Process jobs from queue (called by cron or API)
export async function processJobQueue() {
  // Get pending jobs ordered by priority and scheduled time
  const jobs = await prisma.jobQueue.findMany({
    where: {
      status: 'pending',
      scheduledAt: { lte: new Date() },
    },
    orderBy: [
      { priority: 'desc' },
      { scheduledAt: 'asc' },
    ],
    take: 1, // Process one at a time
  })

  if (jobs.length === 0) {
    return
  }

  const job = jobs[0]

  // Check daily limit
  const campaign = await prisma.campaign.findUnique({
    where: { id: job.campaignId },
  })

  if (!campaign) {
    return
  }

  // Check if daily limit reached
  const today = new Date()
  today.setHours(0, 0, 0, 0)

  const emailsSentToday = await prisma.emailLog.count({
    where: {
      campaignId: campaign.id,
      status: 'sent',
      createdAt: { gte: today },
    },
  })

  if (emailsSentToday >= campaign.dailyLimit) {
    // Schedule for tomorrow
    const tomorrow = new Date()
    tomorrow.setDate(tomorrow.getDate() + 1)
    tomorrow.setHours(0, 0, 0, 0)

    await prisma.jobQueue.update({
      where: { id: job.id },
      data: { scheduledAt: tomorrow },
    })
    return
  }

  // Process the job
  await processEmailJob(job.id)

  // Schedule next job with random delay
  const delay = getRandomDelay()
  const nextJob = await prisma.jobQueue.findFirst({
    where: {
      status: 'pending',
      campaignId: job.campaignId,
      scheduledAt: { lte: new Date() },
    },
    orderBy: [
      { priority: 'desc' },
      { scheduledAt: 'asc' },
    ],
  })

  if (nextJob) {
    // Schedule next job with delay
    const nextScheduled = new Date(Date.now() + delay)
    await prisma.jobQueue.update({
      where: { id: nextJob.id },
      data: { scheduledAt: nextScheduled },
    })
  }
}

// Create follow-up jobs for a campaign
export async function scheduleFollowUps(campaignId: string) {
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: { template: true },
  })

  if (!campaign || !campaign.followUpEnabled || !campaign.followUpTemplateId) {
    return
  }

  // Find leads that need follow-up
  const followUpDate = new Date()
  followUpDate.setDate(followUpDate.getDate() - campaign.followUpDelayDays)

  const campaignLeads = await prisma.campaignLead.findMany({
    where: {
      campaignId,
      status: 'sent',
      sentAt: { lte: followUpDate },
    },
    include: {
      lead: true,
    },
  })

  for (const campaignLead of campaignLeads) {
    // Check if already replied or unsubscribed
    if (
      campaignLead.lead.status === 'replied' ||
      campaignLead.lead.status === 'unsubscribed' ||
      campaignLead.lead.status === 'bounced'
    ) {
      continue
    }

    // Check if follow-up already sent
    const existingFollowUp = await prisma.emailLog.findFirst({
      where: {
        leadId: campaignLead.leadId,
        campaignId,
        isFollowUp: true,
      },
    })

    if (existingFollowUp) {
      continue
    }

    // Create follow-up job
    await prisma.jobQueue.create({
      data: {
        campaignId,
        leadId: campaignLead.leadId,
        type: 'followup',
        status: 'pending',
        scheduledAt: new Date(),
      },
    })
  }
}

