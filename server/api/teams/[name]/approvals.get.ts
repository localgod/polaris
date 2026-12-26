/**
 * @openapi
 * /teams/{name}/approvals:
 *   get:
 *     tags:
 *       - Teams
 *     summary: "[Deprecated] Get team approvals"
 *     description: |
 *       **This endpoint is deprecated and no longer returns data.**
 *
 *       Team-level TIME approvals have been replaced by organization-level TechnologyPolicy.
 *       Use `GET /api/teams/{name}/usage` to see how a team's technologies are governed.
 *
 *       See ADR-0008 and ADR-0009 for the rationale.
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema:
 *           type: string
 *         description: Team name
 *     responses:
 *       410:
 *         description: Gone — team-level approvals replaced by org-level TechnologyPolicy
 */
export default defineEventHandler(() => {
  throw createError({
    statusCode: 410,
    statusMessage: 'Gone',
    message:
      'Team-level TIME approvals are no longer available. ' +
      'Use GET /api/teams/{name}/usage to see how the technologies a team uses are governed. ' +
      'See ADR-0009 for details.'
  })
})
