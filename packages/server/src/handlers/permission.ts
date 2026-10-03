import { Instance } from "@opencode/core/instance/service"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { PermissionAuto } from "@opencode/core/permission/auto"
import { Session } from "@opencode/core/session"
import { Effect } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Api } from "../api"
import { ConflictError, PermissionNotFoundError, PermissionSavedNotFoundError } from "@opencode/protocol/errors"
import { locationErrors, response, sessionInfo } from "../location"
import { missingSession } from "./session-error"

function missingRequest(id: Permission.ID) {
  return new PermissionNotFoundError({ requestID: id, message: `Permission request not found: ${id}` })
}

export const PermissionHandler = HttpApiBuilder.group(Api, "server.permission", (handlers) =>
  Effect.gen(function* () {
    const instances = yield* Instance.Service
    const sessions = yield* Session.Service
    const requireOwnedRequest = Effect.fnUntraced(function* (
      sessionID: Permission.Request["sessionID"],
      requestID: Permission.ID,
    ) {
      const permission = yield* Permission.Service
      const request = yield* permission.get(requestID)
      if (!request || request.sessionID !== sessionID) return yield* missingRequest(requestID)
      return { permission, request }
    })

    return handlers
      .handle(
        "session.permission.auto",
        Effect.fn(function* (ctx) {
          const auto = yield* PermissionAuto.Service
          yield* auto.set(ctx.params.sessionID, ctx.payload.enabled)
          yield* Effect.logInfo("reviewed auto mode updated", {
            sessionID: ctx.params.sessionID,
            enabled: ctx.payload.enabled,
            source: ctx.payload.source ?? "unknown",
          })
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "permission.request.list",
        Effect.fnUntraced(function* () {
          const permission = yield* Permission.Service
          return yield* response(permission.list())
        }),
      )
      .handle(
        "session.permission.create",
        Effect.fnUntraced(function* (ctx) {
          const permission = yield* Permission.Service
          return {
            data: yield* permission
              .ask({
                id: ctx.payload.id,
                sessionID: ctx.params.sessionID,
                action: ctx.payload.action,
                resources: ctx.payload.resources,
                save: ctx.payload.save,
                metadata: ctx.payload.metadata,
                source: ctx.payload.source,
                agent: ctx.payload.agent,
              })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag(
                  "Permission.AlreadyExistsError",
                  (error) =>
                    new ConflictError({
                      resource: error.requestID,
                      message: `Permission request already pending: ${error.requestID}`,
                    }),
                ),
              ),
          }
        }),
      )
      .handle(
        "session.permission.list",
        Effect.fnUntraced(function* (ctx) {
          const session = yield* sessionInfo(sessions, ctx.params.sessionID)
          const requests = yield* Permission.Service.use((permission) =>
            permission.forSession(ctx.params.sessionID),
          ).pipe(instances.provide(session), locationErrors)
          return { data: requests }
        }),
      )
      .handle(
        "session.permission.get",
        Effect.fnUntraced(function* (ctx) {
          const owned = yield* requireOwnedRequest(ctx.params.sessionID, ctx.params.requestID)
          return { data: owned.request }
        }),
      )
      .handle(
        "session.permission.review",
        Effect.fn(function* (ctx) {
          const owned = yield* requireOwnedRequest(ctx.params.sessionID, ctx.params.requestID)
          const auto = yield* PermissionAuto.Service
          return { data: yield* auto.review(owned.request) }
        }),
      )
      .handle(
        "session.permission.denials",
        Effect.fn(function* (ctx) {
          const session = yield* sessionInfo(sessions, ctx.params.sessionID)
          const data = yield* PermissionAuto.Service.use((auto) => auto.denials(ctx.params.sessionID)).pipe(
            instances.provide(session),
            locationErrors,
          )
          return { data }
        }),
      )
      .handle(
        "session.permission.auto.status",
        Effect.fn(function* (ctx) {
          const session = yield* sessionInfo(sessions, ctx.params.sessionID)
          const data = yield* PermissionAuto.Service.use((auto) => auto.status(ctx.params.sessionID)).pipe(
            instances.provide(session),
            locationErrors,
          )
          return { data }
        }),
      )
      .handle(
        "session.permission.reply",
        Effect.fnUntraced(function* (ctx) {
          const owned = yield* requireOwnedRequest(ctx.params.sessionID, ctx.params.requestID)
          yield* owned.permission
            .reply({ requestID: ctx.params.requestID, reply: ctx.payload.decision, message: ctx.payload.message })
            .pipe(Effect.catchTag("Permission.NotFoundError", () => missingRequest(ctx.params.requestID)))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "permission.saved.list",
        Effect.fnUntraced(function* (ctx) {
          const location = yield* Location.Service
          const saved = yield* PermissionSaved.Service
          return {
            data: yield* saved.list({
              projectID: ctx.query.projectID ?? location.project.id,
            }),
          }
        }),
      )
      .handle(
        "permission.saved.update",
        Effect.fnUntraced(function* (ctx) {
          const saved = yield* PermissionSaved.Service
          return {
            data: yield* saved
              .update({ id: ctx.params.id, action: ctx.payload.action, resource: ctx.payload.resource })
              .pipe(
                Effect.catchTags({
                  "PermissionSaved.NotFoundError": (error) =>
                    new PermissionSavedNotFoundError({
                      id: error.id,
                      message: `Saved permission not found: ${error.id}`,
                    }),
                  "PermissionSaved.ConflictError": (error) =>
                    new ConflictError({
                      resource: error.id,
                      message: `A saved permission already allows ${error.action} for ${error.resource}`,
                    }),
                }),
              ),
          }
        }),
      )
      .handle(
        "permission.saved.remove",
        Effect.fnUntraced(function* (ctx) {
          const saved = yield* PermissionSaved.Service
          yield* saved.remove(ctx.params.id)
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "permission.auto.defaults",
        Effect.fn(function* () {
          const auto = yield* PermissionAuto.Service
          return yield* response(auto.defaults())
        }),
      )
      .handle(
        "permission.auto.config",
        Effect.fn(function* () {
          const auto = yield* PermissionAuto.Service
          return yield* response(auto.effective())
        }),
      )
      .handle(
        "permission.auto.critique",
        Effect.fn(function* () {
          const auto = yield* PermissionAuto.Service
          const text = yield* auto.critique()
          return yield* response(Effect.succeed({ text }))
        }),
      )
  }),
)
