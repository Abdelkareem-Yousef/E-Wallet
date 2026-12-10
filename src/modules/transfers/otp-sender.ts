import { logger } from '../../logger';

export interface OtpMessage {
  userId: string;
  email: string;
  code: string;
  amount: number;
  recipientEmail: string;
  expiresAt: Date;
}

/**
 * How one-time codes reach the user. Behind an interface, like PaymentProvider:
 * in production you'd plug in an email or SMS service (SendGrid, Twilio, AWS SES)
 * without touching the transfer logic.
 */
export interface OtpSender {
  send(message: OtpMessage): Promise<void>;
}

/**
 * Development sender: writes the code to the server log. In non-production
 * environments the API also returns it as `devCode`, so it can be tested in Postman.
 */
export const consoleOtpSender: OtpSender = {
  async send({ userId, email, code, amount, recipientEmail }) {
    logger.warn({ userId, email, amount, recipientEmail, code }, 'DEV OTP: replace consoleOtpSender with email/SMS in production');
  },
};

let current: OtpSender = consoleOtpSender;
export const otpSender = () => current;
/** Test hook / production wiring: swap in another sender. */
export const setOtpSender = (sender: OtpSender) => {
  current = sender;
};
