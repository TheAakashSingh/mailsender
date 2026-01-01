import nodemailer from 'nodemailer'
import { prisma } from './prisma'

interface SMTPConfig {
  host: string
  port: number
  secure: boolean
  auth: {
    user: string
    password: string
  }
  fromEmail: string
  fromName?: string
}

export async function getActiveSMTPAccount() {
  const account = await prisma.sMTPAccount.findFirst({
    where: { isActive: true },
  })

  if (!account) {
    throw new Error('No active SMTP account found')
  }

  return account
}

export async function createTransporter(config: SMTPConfig) {
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: {
      user: config.auth.user,
      pass: config.auth.password,
    },
  })
}

export function replaceTemplateVariables(
  text: string,
  variables: Record<string, string>
): string {
  let result = text
  Object.entries(variables).forEach(([key, value]) => {
    const regex = new RegExp(`{{${key}}}`, 'g')
    result = result.replace(regex, value || '')
  })
  return result
}

export function addUnsubscribeLine(body: string): string {
  if (!body.includes('Reply STOP')) {
    return body + '\n\n---\nReply STOP to unsubscribe'
  }
  return body
}

export async function sendEmail(
  to: string,
  subject: string,
  body: string,
  smtpAccountId: string
) {
  const account = await prisma.sMTPAccount.findUnique({
    where: { id: smtpAccountId },
  })

  if (!account) {
    throw new Error('SMTP account not found')
  }

  const transporter = await createTransporter({
    host: account.host,
    port: account.port,
    secure: account.secure,
    auth: {
      user: account.username,
      password: account.password,
    },
    fromEmail: account.fromEmail,
    fromName: account.fromName || undefined,
  })

  const info = await transporter.sendMail({
    from: account.fromName
      ? `${account.fromName} <${account.fromEmail}>`
      : account.fromEmail,
    to,
    subject,
    text: body, // Plain text only
  })

  return info
}

// Check if email is unsubscribed
export async function isUnsubscribed(email: string): Promise<boolean> {
  const unsub = await prisma.unsubscribe.findFirst({
    where: { email: email.toLowerCase() },
  })
  return !!unsub
}

// Check if reply contains unsubscribe keywords
export function isUnsubscribeReply(replyText: string): boolean {
  const unsubscribeKeywords = ['stop', 'unsubscribe', 'remove', 'opt-out']
  const lowerText = replyText.toLowerCase()
  return unsubscribeKeywords.some((keyword) => lowerText.includes(keyword))
}

