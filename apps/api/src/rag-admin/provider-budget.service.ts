import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Interval } from '@nestjs/schedule';
import { DEFAULT_OPENROUTER_BASE_URL } from '../config/ai-gateway';
import {
  PROVIDER_BUDGET_READER,
  createEmptyBudgetSnapshot,
  type ProviderBudgetReader,
  type ProviderBudgetSnapshot,
  type ProviderBudgetStatus,
} from './provider-budget';

/**
 * Cada cuánto se consulta el tope del proveedor. Es una lectura de metadatos
 * gratuita; 15 minutos bastan para ver llegar el 70 % sin generar tráfico
 * apreciable. El plan Free de Render duerme la instancia sin tráfico, pero
 * `.github/workflows/keep-api-warm.yml` la despierta cada 5 minutos, así que el
 * intervalo se cumple mientras el servicio esté en pie.
 */
export const BUDGET_CHECK_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Un despertar de Render vuelve a ejecutar `onModuleInit`. Sin este mínimo, cada
 * arranque en frío sondeaba de nuevo sin aportar información nueva.
 */
const MIN_REFRESH_INTERVAL_MS = 60_000;

/**
 * Sondea el presupuesto del proveedor de IA y deja una instantánea consultable.
 *
 * El 2026-11-30 la clave agotó su tope y nadie lo supo hasta que el chat dejó de
 * responder. Esta sonda se ejecuta por su cuenta (no depende de que alguien abra
 * un panel), no genera tokens ni consume saldo, y solo escribe un aviso cuando
 * el estado cambia: un registro repetido cada 15 minutos se ignora.
 */
@Injectable()
export class ProviderBudgetService implements OnModuleInit {
  private readonly logger = new Logger(ProviderBudgetService.name);
  private snapshot: ProviderBudgetSnapshot =
    createEmptyBudgetSnapshot('unknown');
  private running = false;
  private lastStartedAt = 0;
  private lastLoggedStatus: ProviderBudgetStatus | null = null;

  constructor(
    private readonly config: ConfigService,
    @Inject(PROVIDER_BUDGET_READER)
    private readonly reader: ProviderBudgetReader,
  ) {}

  onModuleInit(): void {
    void this.refresh();
  }

  /** Instantánea vigente, sin red: es lo que lee la ruta de administración. */
  getSnapshot(): ProviderBudgetSnapshot {
    // Copia congelada: ningún consumidor puede alterar el estado compartido.
    return Object.freeze({ ...this.snapshot });
  }

  /**
   * Refresca la instantánea. Nunca lanza: un fallo del sondeo se convierte en
   * `unavailable`, que es visible, y jamás tumba el proceso que lo ejecuta.
   */
  @Interval('ai-budget-probe', BUDGET_CHECK_INTERVAL_MS)
  async refresh(): Promise<ProviderBudgetSnapshot> {
    const now = Date.now();
    if (this.running) return this.snapshot;
    if (now - this.lastStartedAt < MIN_REFRESH_INTERVAL_MS)
      return this.snapshot;

    this.running = true;
    this.lastStartedAt = now;
    try {
      const snapshot = await this.reader({
        apiKey: this.config.get<string>('OPENROUTER_API_KEY') || null,
        baseUrl:
          this.config.get<string>('AI_GATEWAY_BASE_URL') ||
          DEFAULT_OPENROUTER_BASE_URL,
      });
      this.snapshot = snapshot;
      this.logTransition(snapshot);
      return snapshot;
    } catch {
      // El lector no debería lanzar; si lo hace, se declara no disponible sin
      // arruinar la instantánea anterior.
      const fallback = createEmptyBudgetSnapshot('unavailable');
      this.snapshot = { ...fallback, checkedAt: new Date(now).toISOString() };
      this.logTransition(this.snapshot);
      return this.snapshot;
    } finally {
      this.running = false;
    }
  }

  /**
   * Un aviso por cambio de estado. No incluye la clave ni datos de la petición:
   * solo el estado, el porcentaje y la ventana.
   */
  private logTransition(snapshot: ProviderBudgetSnapshot): void {
    if (this.lastLoggedStatus === snapshot.status) return;
    this.lastLoggedStatus = snapshot.status;

    const detail = [
      `estado=${snapshot.status}`,
      `tope=${snapshot.limitUsd ?? 'sin datos'} USD`,
      `gasto=${snapshot.spendUsd ?? 'sin datos'} USD`,
      `restante=${snapshot.remainingUsd ?? 'sin datos'} USD`,
      `porcentaje=${snapshot.percentUsed ?? 'sin datos'}`,
      `reinicia=${snapshot.resetsAt ?? 'sin datos'}`,
      `leido=${snapshot.checkedAt ?? 'sin datos'}`,
      `http=${snapshot.httpStatus ?? 'sin respuesta'}`,
    ].join(' ');

    // «No aplica» solo es informativo si hay otro proveedor configurado; sin
    // ninguna clave, el silencio es el mismo fallo silencioso del 30-11.
    const notApplicableWithFallback =
      snapshot.status === 'not_applicable' &&
      Boolean(this.config.get<string>('OPENAI_API_KEY'));

    if (
      snapshot.status === 'warning' ||
      snapshot.status === 'exhausted' ||
      snapshot.status === 'unknown' ||
      snapshot.status === 'unavailable' ||
      (snapshot.status === 'not_applicable' && !notApplicableWithFallback)
    ) {
      this.logger.warn(`[ai-budget] ${detail}`);
      return;
    }

    this.logger.log(`[ai-budget] ${detail}`);
  }
}
