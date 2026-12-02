import { Module } from '@nestjs/common';
import { AuthorizationModule } from '../authorization/authorization.module';
import { IngestionModule } from '../ingestion/ingestion.module';
import { RagModule } from '../rag/rag.module';
import { SupabaseModule } from '../supabase/supabase.module';
import { PROVIDER_BUDGET_READER, readProviderBudget } from './provider-budget';
import { ProviderBudgetService } from './provider-budget.service';
import { RagReadinessController } from './rag-readiness.controller';
import { RagReadinessService } from './rag-readiness.service';

@Module({
  imports: [AuthorizationModule, IngestionModule, RagModule, SupabaseModule],
  controllers: [RagReadinessController],
  providers: [
    RagReadinessService,
    ProviderBudgetService,
    { provide: PROVIDER_BUDGET_READER, useValue: readProviderBudget },
  ],
  exports: [RagReadinessService],
})
export class RagAdminModule {}
