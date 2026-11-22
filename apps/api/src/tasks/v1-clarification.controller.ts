import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  CLARIFICATION_DECISIONS,
  CLARIFICATION_TEXT_MAX_LENGTH,
  V1_ERROR_CODES,
  WorkmeshError,
  type ClarificationAnswer,
  type ClarificationProposal,
} from '@workmesh/shared';
import { V1AuthGuard, type V1Request } from '../auth/v1-auth.guard';
import { requireIdempotencyKey } from '../common/v1-idempotency';
import { V1ClarificationService } from './v1-clarification.service';

const INT_MAX = 2147483647;

class ProposeClarificationDto implements ClarificationProposal {
  @IsUUID() claimId!: string;
  @IsInt() @Min(1) @Max(INT_MAX) expectedTaskVersion!: number;
  @IsInt() @Min(1) @Max(INT_MAX) expectedTaskGeneration!: number;
  @IsString() @MaxLength(CLARIFICATION_TEXT_MAX_LENGTH) question!: string;
  @IsBoolean() blocksTask!: boolean;
  @IsOptional() @IsUUID() snapshotId?: string | null;
  @IsOptional() @IsUUID() dependsOnTaskId?: string | null;
}
class AnswerClarificationDto implements ClarificationAnswer {
  @IsInt() @Min(1) @Max(INT_MAX) expectedVersion!: number;
  @IsInt() @Min(1) @Max(INT_MAX) expectedTaskVersion!: number;
  @IsIn(CLARIFICATION_DECISIONS) decision!: ClarificationAnswer['decision'];
  @IsString() @MaxLength(CLARIFICATION_TEXT_MAX_LENGTH) body!: string;
}
class ListClarificationsDto {
  @IsOptional() @IsUUID() cursor?: string;
  @IsOptional() @IsUUID() focus?: string;
}
class ListClarificationResponsesDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(2) @Max(INT_MAX) beforeVersion?: number;
}

function principalOf(request: V1Request) {
  if (!request.v1Principal)
    throw new WorkmeshError(V1_ERROR_CODES.AUTH_REQUIRED, 'AUTH_REQUIRED', undefined, 401);
  return request.v1Principal;
}
function operationOf(request: V1Request, key: string | undefined) {
  return {
    method: request.method,
    route: request.originalUrl ?? request.url,
    key: requireIdempotencyKey(key),
    now: new Date(),
  };
}

@UseGuards(V1AuthGuard)
@Controller('v1/tasks/:taskId/clarifications')
export class V1ClarificationController {
  constructor(private readonly clarifications: V1ClarificationService) {}

  @Get()
  list(
    @Req() request: V1Request,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Query() query: ListClarificationsDto,
  ) {
    return this.clarifications.list(principalOf(request), taskId, query.cursor, query.focus);
  }

  @Post()
  ask(
    @Req() request: V1Request,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Body() input: ProposeClarificationDto,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.clarifications.mutate(
      principalOf(request),
      taskId,
      { kind: 'ASK', input },
      operationOf(request, key),
    );
  }

  @Get(':clarificationId/responses')
  responses(
    @Req() request: V1Request,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Param('clarificationId', ParseUUIDPipe) clarificationId: string,
    @Query() query: ListClarificationResponsesDto,
  ) {
    return this.clarifications.responses(
      principalOf(request),
      taskId,
      clarificationId,
      query.beforeVersion,
    );
  }

  @Post(':clarificationId/responses')
  answer(
    @Req() request: V1Request,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Param('clarificationId', ParseUUIDPipe) clarificationId: string,
    @Body() input: AnswerClarificationDto,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.clarifications.mutate(
      principalOf(request),
      taskId,
      { kind: 'ANSWER', clarificationId, input },
      operationOf(request, key),
    );
  }
}
