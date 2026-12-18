/**
 * The page stylesheet.
 *
 * Layout rules are copied from the shipped settings pages (card stroke, xl
 * radius, section rhythm) and reference theme tokens only, so a theme switch
 * repaints the page without a plugin release. The build script inlines this
 * text as one string literal; editing it here is the only way to change it.
 */
export default `
.sa-page{display:flex;flex-direction:column;gap:14px;padding:8px 0;min-width:0;max-width:760px;color:var(--dsw-alias-label-primary);font-size:14px;line-height:22px}
.sa-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px 16px;flex-wrap:wrap}
.sa-headCopy{display:flex;flex-direction:column;gap:4px;min-width:0}
.sa-title{margin:0;font-size:16px;font-weight:500;line-height:24px}
.sa-intro{margin:0;max-width:520px;color:var(--dsw-alias-label-tertiary);font-size:14px;line-height:22px}
.sa-list{display:flex;flex-direction:column;gap:14px;min-width:0}
.sa-progress{font-variant-numeric:tabular-nums}
.sa-toolbar{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;min-width:0}
.sa-group{display:flex;flex-direction:column;gap:6px;min-width:0}
.sa-groupHead{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 0 2px}
.sa-groupTitle{margin:0;font-size:14px;font-weight:500;line-height:22px}
.sa-groupCount{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.sa-card{border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-xl,16px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1));padding:2px 16px}
.sa-row{display:flex;flex-direction:column;gap:2px;box-sizing:border-box;padding:8px 0}
.sa-rowTop{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:36px}
.sa-divider{border-top:.5px solid var(--dsw-alias-border-l2)}
.sa-rowMain{display:flex;flex-direction:column;gap:2px;min-width:0}
.sa-rowTitle{max-width:100%;font-size:14px;font-weight:500;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sa-rowMeta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.sa-dot{width:2px;height:2px;border-radius:50%;background:currentColor;opacity:.6;flex:none}
.sa-rowActions{display:flex;align-items:center;gap:8px;flex:none}
.sa-danger{color:var(--dsw-alias-state-error-primary);--dsh-button-outline-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent)}
.sa-dangerGlyph{margin-right:4px;font-size:11px;line-height:1}
.sa-status{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.sa-statusRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.sa-footer{display:flex;flex-direction:column;gap:4px;padding-top:2px}
.sa-empty{margin:0;padding:18px 0;color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:20px}
.sa-error{margin:0;color:var(--dsw-alias-state-error-primary);font-size:13px;line-height:20px}
.sa-notice{margin:0;padding:8px 12px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:12.5px;line-height:19px}
.sa-details{display:flex;flex-direction:column;gap:2px;padding:2px 0 8px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.sa-detailsRow{display:flex;gap:6px}
.sa-detailsKey{color:var(--dsw-alias-label-secondary)}
.sa-modalBody{display:flex;flex-direction:column;gap:8px;font-size:13px;line-height:20px}
.sa-modalText{margin:0;color:var(--dsw-alias-label-secondary)}
.sa-modalHint{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.sa-modalFooter{display:flex;align-items:center;justify-content:flex-end;gap:8px}
.sa-cascade{display:flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary);font-size:12.5px}
.sa-fbCheck{display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary);font-size:12.5px;line-height:20px;cursor:pointer}
.sa-fbMenuRow{display:flex;align-items:center;gap:8px;width:100%;padding:6px 10px;border:0;border-radius:8px;background:0 0;color:inherit;font:inherit;font-size:13px;line-height:20px;text-align:left;cursor:pointer}
.sa-fbMenuRow:hover{background:var(--dsw-alias-interactive-bg-hover)}
.sa-fbMenuRow:disabled{opacity:.5;cursor:default}
.sa-fbMenuRowIcon{display:inline-flex;flex:none}
.sa-srOnly{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.sa-fbBtn{box-sizing:border-box;height:28px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:8px;background:0 0;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;cursor:pointer}
.sa-fbBtn:disabled{opacity:.5;cursor:default}
.sa-fb-ghost{border-color:transparent}
.sa-fb-primary{border-color:transparent;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-bg-base))}
.sa-fb-sm{height:26px;padding:0 8px;font-size:12.5px}
.sa-fbSeg{display:inline-flex;border:.5px solid var(--dsw-alias-border-l3);border-radius:8px;overflow:hidden}
.sa-fbSeg > button{height:26px;padding:0 10px;border:0;border-radius:0;background:0 0;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;cursor:pointer}
.sa-fbSeg > button[data-active="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.sa-fbSeg > button:disabled{opacity:.5;cursor:default}
.sa-fbOverlay{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.42)}
.sa-fbDialog{display:flex;flex-direction:column;gap:12px;width:min(460px,100%);padding:20px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-xl,16px);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent,0 12px 32px rgba(0,0,0,.35))}
.sa-fbDialogTitle{margin:0;font-size:16px;font-weight:500;line-height:24px}
.sa-fbToast{position:fixed;left:50%;bottom:32px;z-index:1300;transform:translateX(-50%);padding:8px 14px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;box-shadow:var(--dsw-elevation-prominent,0 8px 24px rgba(0,0,0,.3))}
.sa-dialogGuard{display:contents}
.sa-tip{display:contents}
.sa-tipAnchor{display:inline-flex}
.sa-detailsActions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.sa-more{display:flex;justify-content:center;padding:6px 0 8px}
.sa-icon{display:block;flex:none}
.sa-fbInput{display:inline-flex;align-items:center;min-width:0}
.sa-fbInput input{box-sizing:border-box;width:100%;height:28px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:8px;background:0 0;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px}
.sa-fbInputIcon{display:inline-flex;flex:none;margin-right:6px;color:var(--dsw-alias-label-tertiary)}
.sa-idleDays{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-secondary);font-size:12.5px;line-height:20px}
/* The Host Input wrapper owns the border/radius/focus chrome; the inner input
   only carries layout and type. Painting chrome on both layers drew the double
   box, so the wrapper gets the width and the input stays chrome-less. */
.sa-idleField{flex:none;width:96px}
.sa-idleDays input{width:100%;color:var(--dsw-alias-label-primary);font-size:12.5px}
`
