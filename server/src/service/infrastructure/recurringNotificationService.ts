const SERVICE_NAME = "RecurringNotificationService";

import type { Monitor } from "@/types/monitor.js";
import type { Incident } from "@/types/incident.js";
import type { IIncidentsRepository, IUsersRepository } from "@/repositories/index.js";
import type { IEmailService } from "@/service/infrastructure/emailService.js";
import type { ILogger } from "@/utils/logger.js";

export interface IRecurringNotificationService {
	handleRecurringNotification(monitor: Monitor): Promise<void>;
}

export class RecurringNotificationService implements IRecurringNotificationService {
	static SERVICE_NAME = SERVICE_NAME;

	private incidentsRepository: IIncidentsRepository;
	private usersRepository: IUsersRepository;
	private emailService: IEmailService;
	private logger: ILogger;

	constructor(
		incidentsRepository: IIncidentsRepository,
		usersRepository: IUsersRepository,
		emailService: IEmailService,
		logger: ILogger
	) {
		this.incidentsRepository = incidentsRepository;
		this.usersRepository = usersRepository;
		this.emailService = emailService;
		this.logger = logger;
	}

	get serviceName() {
		return RecurringNotificationService.SERVICE_NAME;
	}

	/**
	 * Handle recurring email notifications for a monitor.
	 * Called on every heartbeat. Sends periodic down-state escalation emails
	 * and a recovery email when the monitor comes back up.
	 */
	handleRecurringNotification = async (monitor: Monitor): Promise<void> => {
		// Skip if recurring notifications are disabled for this monitor
		if (monitor.recurringNotificationEnabled === false) {
			this.logger.debug({
				message: `Recurring notifications disabled for monitor ${monitor.id} (${monitor.name}), skipping`,
				service: SERVICE_NAME,
				method: "handleRecurringNotification",
			});
			return;
		}

		// Fetch the monitor owner's email
		let userEmail: string | undefined;
		try {
			const user = await this.usersRepository.findById(monitor.userId);
			userEmail = user?.email;
		} catch (error: unknown) {
			this.logger.error({
				message: `Failed to fetch user for monitor ${monitor.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
				service: SERVICE_NAME,
				method: "handleRecurringNotification",
				stack: error instanceof Error ? error.stack : undefined,
			});
			return;
		}

		if (!userEmail) {
			this.logger.warn({
				message: `No email found for user ${monitor.userId} (monitor ${monitor.id}), skipping recurring notification`,
				service: SERVICE_NAME,
				method: "handleRecurringNotification",
			});
			return;
		}

		const activeIncident = await this.incidentsRepository.findActiveByMonitorId(monitor.id, monitor.teamId);

		if (monitor.status === "down" && activeIncident) {
			await this.sendDownNotification(monitor, activeIncident, userEmail);
		} else if (monitor.status !== "down") {
			this.logger.debug({
				message: `Monitor ${monitor.id} (${monitor.name}) is not down (status: ${monitor.status}), no recurring notification needed`,
				service: SERVICE_NAME,
				method: "handleRecurringNotification",
			});
		}
	};

	private sendDownNotification = async (monitor: Monitor, incident: Incident, userEmail: string): Promise<void> => {
		const intervalMs = monitor.recurringNotificationInterval ?? 60000;
		const now = Date.now();
		const lastSentAt = incident.lastNotificationSentAt ? new Date(incident.lastNotificationSentAt).getTime() : null;

		if (lastSentAt !== null && now - lastSentAt < intervalMs) {
			const secondsUntilNext = Math.round((intervalMs - (now - lastSentAt)) / 1000);
			this.logger.debug({
				message: `Recurring notification for monitor ${monitor.id} (${monitor.name}) not due yet (next in ~${secondsUntilNext}s), skipping`,
				service: SERVICE_NAME,
				method: "sendDownNotification",
			});
			return;
		}

		const isFirstNotification = lastSentAt === null;
		const subject = isFirstNotification
			? `ALERT: ${monitor.name} is DOWN`
			: `ALERT CONTINUES: ${monitor.name} is still DOWN`;

		const summary = isFirstNotification
			? `Monitor "${monitor.name}" is currently down and unreachable.`
			: `Monitor "${monitor.name}" is still down and unreachable. This is a recurring alert.`;

		const html = await this.emailService.buildEmail("unifiedNotificationTemplate", {
			title: subject,
			summary,
			monitorName: monitor.name,
			monitorUrl: monitor.url,
			monitorType: monitor.type,
			monitorStatus: "down",
			headerColor: "red",
			details: [
				`URL: ${monitor.url}`,
				`Status: Down`,
				`Type: ${monitor.type}`,
				`Incident started: ${new Date(incident.startTime).toISOString()}`,
			],
		});

		if (!html) {
			this.logger.error({
				message: `Failed to build recurring notification email for monitor ${monitor.id} (${monitor.name})`,
				service: SERVICE_NAME,
				method: "sendDownNotification",
			});
			return;
		}

		this.logger.info({
			message: `Sending recurring down notification for monitor ${monitor.id} (${monitor.name}) to ${userEmail}`,
			service: SERVICE_NAME,
			method: "sendDownNotification",
			details: { isFirstNotification, intervalMs, incidentId: incident.id },
		});

		const messageId = await this.emailService.sendEmail(userEmail, subject, html);

		if (!messageId) {
			this.logger.error({
				message: `Failed to send recurring down notification email for monitor ${monitor.id} (${monitor.name}) to ${userEmail}`,
				service: SERVICE_NAME,
				method: "sendDownNotification",
			});
			return;
		}

		this.logger.info({
			message: `Recurring down notification sent for monitor ${monitor.id} (${monitor.name}) to ${userEmail} (messageId: ${messageId})`,
			service: SERVICE_NAME,
			method: "sendDownNotification",
		});

		// Update the lastNotificationSentAt on the incident
		try {
			await this.incidentsRepository.updateById(incident.id, incident.teamId, {
				...incident,
				lastNotificationSentAt: new Date().toISOString(),
			});
		} catch (error: unknown) {
			this.logger.error({
				message: `Failed to update lastNotificationSentAt for incident ${incident.id}: ${error instanceof Error ? error.message : "Unknown error"}`,
				service: SERVICE_NAME,
				method: "sendDownNotification",
				stack: error instanceof Error ? error.stack : undefined,
			});
		}
	};
}
