import { GristDoc } from "app/client/components/GristDoc";
import { allCommands } from "app/client/components/commands";
import { FormLinkGenerator, GeneratedFormLink, FormWithPrefill, PrefillFieldInfo, FieldPrefillMode } from "app/client/components/FormLinkGenerator";
import { makeT } from "app/client/lib/localization";
import { reportError } from "app/client/models/errors";
import { icon } from "app/client/ui2018/icons";
import { menuDivider, menuItemCmd, menuItem, menuItemAsync, menuItemSubmenu } from "app/client/ui2018/menus";
import { bigPrimaryButton, cssButton } from "app/client/ui2018/buttons";
import { modal, saveModal } from "app/client/ui2018/modals";
import { copyToClipboard } from "app/client/lib/clipboardUtils";
import { showTransientTooltip } from "app/client/ui/tooltips";
import { ViewSectionRec } from "app/client/models/entities/ViewSectionRec";
import { CellValue } from "app/plugin/GristData";
import { isSyntheticRowId } from "app/client/models/DataTableModelWithDiff";

import { Computed, dom, MultiHolder, Observable, styled, testId, theme, vars } from "grainjs";

const t = makeT("CardContextMenu");

export interface ICardContextMenu {
  disableInsert: boolean;
  disableDelete: boolean;
  isViewSorted: boolean;
  numRows: number;
  gristDoc: GristDoc;
  viewSection: ViewSectionRec;
  rowId: number | null;
}

export function CardContextMenu({
  disableInsert,
  disableDelete,
  isViewSorted,
  numRows,
  gristDoc,
  viewSection,
  rowId,
}: ICardContextMenu) {
  const result: Element[] = [];
  if (isViewSorted) {
    result.push(
      menuItemCmd(allCommands.insertRecordAfter, t("Insert card"),
        dom.cls("disabled", disableInsert)),
    );
  } else {
    result.push(
      menuItemCmd(allCommands.insertRecordBefore, t("Insert card above"),
        dom.cls("disabled", disableInsert)),
      menuItemCmd(allCommands.insertRecordAfter, t("Insert card below"),
        dom.cls("disabled", disableInsert)),
    );
  }
  result.push(
    menuItemCmd(allCommands.duplicateRows, t("Duplicate card"),
      dom.cls("disabled", disableInsert || numRows === 0)),
  );
  result.push(
    menuDivider(),
    menuItemCmd(allCommands.deleteRecords, t("Delete card"),
      dom.cls("disabled", disableDelete)),
  );
  result.push(
    menuDivider(),
    menuItemCmd(allCommands.copyLink, t("Copy anchor link")),
  );

  if (rowId !== null && !isSyntheticRowId(rowId)) {
    result.push(
      menuDivider(),
      _buildGenerateFormLinkMenu(gristDoc, viewSection, rowId),
    );
  }

  return result;
}

function _buildGenerateFormLinkMenu(
  gristDoc: GristDoc,
  viewSection: ViewSectionRec,
  rowId: number,
) {
  return menuItemAsync(async () => {
    try {
      const generator = new FormLinkGenerator(gristDoc);
      const forms = await generator.getPublishedForms();

      if (forms.length === 0) {
        _showNoFormsModal();
        return;
      }

      _showFormSelectModal(gristDoc, viewSection, rowId, generator, forms);
    } catch (e) {
      reportError(e);
    }
  },
    dom("span", t("Generate form link...")),
    icon("Share"),
  );
}

function _showNoFormsModal() {
  modal((ctl, owner) => [
    cssModalTitle(t("No published forms available")),
    cssModalBody(t(
      "There are no published forms in this document. " +
      "Please create and publish a form first before using this feature."
    )),
    cssModalButtons(
      bigPrimaryButton(t("Got it"), dom.on("click", () => ctl.close())),
    ),
  ]);
}

function _showFormSelectModal(
  gristDoc: GristDoc,
  viewSection: ViewSectionRec,
  rowId: number,
  generator: FormLinkGenerator,
  forms: FormWithPrefill[],
) {
  saveModal((ctl, owner) => {
    const selectedForm = Observable.create<FormWithPrefill | null>(owner, null);
    const selectedFields = Observable.create<Map<string, FieldPrefillMode>>(owner, new Map());
    const generatedLink = Observable.create<GeneratedFormLink | null>(owner, null);
    const isGenerating = Observable.create<boolean>(owner, false);

    const currentSectionTableId = viewSection.table().tableId.peek();

    const eligibleForms = forms.filter(form => {
      const formTableId = form.formSection.table().tableId.peek();
      return form.prefillFields.some(f => {
        if (!f.canAcceptFromUrl) return false;
        if (f.isReference) {
          const refTableMatch = f.type.includes(`:${currentSectionTableId}`) ||
                                f.type.endsWith(`:${currentSectionTableId}`);
          return refTableMatch;
        }
        return false;
      });
    });

    if (eligibleForms.length > 0) {
      selectedForm.set(eligibleForms[0]);
      _updateSelectedFields(selectedFields, eligibleForms[0]);
    }

    const canGenerate = Computed.create(owner, use => {
      const form = use(selectedForm);
      const fields = use(selectedFields);
      if (!form) return false;
      let hasSelected = false;
      fields.forEach((mode, colId) => {
        if (mode !== null && mode !== undefined) hasSelected = true;
      });
      return hasSelected;
    });

    const generateLink = async () => {
      const form = selectedForm.get();
      if (!form) return;

      isGenerating.set(true);
      try {
        const fieldsToPrefill: { colId: string; mode: FieldPrefillMode }[] = [];
        const fields = selectedFields.get();
        fields.forEach((mode, colId) => {
          if (mode !== null && mode !== undefined) {
            fieldsToPrefill.push({ colId, mode });
          }
        });

        const formTableId = form.formSection.table().tableId.peek();
        const formTableModel = gristDoc.getTableModelMaybeWithDiff(formTableId);

        const recordValues = new Map<string, { value: CellValue; displayValue: string | null }>();

        const viewFields = form.formSection.viewFields.peek().all();
        for (const field of viewFields) {
          const colId = field.column.peek().colId.peek();
          const type = field.column.peek().type.peek();
          const isReference = type.startsWith("Ref:") || type === "Ref";

          if (!isReference) {
            continue;
          }

          const refTableMatch = type.includes(`:${currentSectionTableId}`) ||
                                type.endsWith(`:${currentSectionTableId}`);

          if (!refTableMatch) {
            continue;
          }

          let displayValue: string | null = null;
          try {
            const visibleCol = field.visibleColModel.peek();
            if (visibleCol) {
              const refTableId = visibleCol.table.peek().tableId.peek();
              const refTableModel = gristDoc.getTableModelMaybeWithDiff(refTableId);
              if (refTableModel) {
                const cellValue = refTableModel.tableData.getValue(rowId, visibleCol.colId.peek());
                if (cellValue !== null && cellValue !== undefined) {
                  displayValue = String(cellValue);
                }
              }
            }
          } catch (e) {
            displayValue = String(rowId);
          }

          recordValues.set(colId, {
            value: rowId,
            displayValue: displayValue || String(rowId),
          });
        }

        const link = generator.generateFormLink(form, recordValues, fieldsToPrefill);
        generatedLink.set(link);
      } catch (e) {
        reportError(e);
      } finally {
        isGenerating.set(false);
      }
    };

    const copyLink = async (elem: HTMLElement) => {
      const link = generatedLink.get();
      if (!link) return;

      try {
        await copyToClipboard(link.url);
        showTransientTooltip(elem, t("Link copied to clipboard"), { key: "form-link-menu" });
      } catch (e) {
        reportError(e);
      }
    };

    const openLink = () => {
      const link = generatedLink.get();
      if (!link) return;
      window.open(link.url, "_blank");
    };

    selectedForm.addListener((form) => {
      if (form) {
        _updateSelectedFields(selectedFields, form);
        generatedLink.set(null);
      }
    });

    return {
      title: t("Generate form link with prefilled values"),
      body: dom("div",
        dom.maybe(use => eligibleForms.length === 0, () =>
          cssModalBody(t("No eligible forms found. Please ensure you have a published form with a reference field pointing to this table."))
        ),
        dom.maybe(use => eligibleForms.length > 0 && !use(generatedLink), () => [
          cssFormSelectSection(
            cssFormLabel(t("Select target form:")),
            cssSelect(
              dom.on("change", (ev, elem) => {
                const idx = parseInt(elem.value, 10);
                selectedForm.set(eligibleForms[idx] || null);
              }),
              dom.forEach(eligibleForms, (form, idx) =>
                dom("option",
                  dom.prop("value", String(idx)),
                  dom.prop("selected", use => use(selectedForm) === form),
                  form.formTitle
                )
              )
            ),
          ),
          cssFieldSelectSection(
            cssFormLabel(t("Select fields and mode:")),
            cssFieldList(
              dom.domComputed(selectedForm, form => {
                if (!form) return null;
                const currentTableId = viewSection.table().tableId.peek();
                const eligibleFields = form.prefillFields.filter(f => {
                  if (!f.canAcceptFromUrl) return false;
                  if (f.isReference) {
                    return f.type.includes(`:${currentTableId}`) ||
                           f.type.endsWith(`:${currentTableId}`);
                  }
                  return false;
                });

                return dom.forEach(eligibleFields, field =>
                  cssFieldItem(
                    cssFieldLabel(field.label),
                    cssModeSelect(
                      dom.on("change", (ev, elem) => {
                        const newFields = new Map(selectedFields.get());
                        const mode = elem.value as FieldPrefillMode;
                        newFields.set(field.colId, mode);
                        selectedFields.set(newFields);
                        generatedLink.set(null);
                      }),
                      dom("option",
                        { value: FieldPrefillMode.EDITABLE },
                        dom.prop("selected", use => use(selectedFields).get(field.colId) === FieldPrefillMode.EDITABLE),
                        t("Display & Editable")
                      ),
                      dom("option",
                        { value: FieldPrefillMode.LOCKED },
                        dom.prop("selected", use => use(selectedFields).get(field.colId) === FieldPrefillMode.LOCKED),
                        t("Display & Locked")
                      ),
                      dom("option",
                        { value: FieldPrefillMode.HIDDEN },
                        dom.prop("selected", use => use(selectedFields).get(field.colId) === FieldPrefillMode.HIDDEN),
                        t("Hidden")
                      ),
                    ),
                  )
                );
              })
            )
          ),
        ]),
        dom.maybe(generatedLink, link =>
          cssResultSection(
            cssResultLabel(t("Generated link:")),
            cssUrlBox(
              cssUrlInput(
                { readonly: true, value: link.url },
                dom.on("click", (_ev, el) => { setTimeout(() => el.select(), 0); }),
              ),
            ),
            cssResultButtons(
              cssCopyButton(
                t("Copy link"),
                dom.on("click", copyLink),
                testId("copy-form-link"),
              ),
              cssOpenButton(
                t("Open in new tab"),
                dom.on("click", openLink),
                testId("open-form-link"),
              ),
            ),
          )
        ),
      ),
      saveLabel: use => use(generatedLink) ? t("Generate another") : t("Generate link"),
      saveDisabled: Computed.create(owner, use => !use(canGenerate) || use(isGenerating)),
      saveFunc: async () => {
        if (generatedLink.get()) {
          generatedLink.set(null);
        } else {
          await generateLink();
        }
      },
    };
  });
}

function _updateSelectedFields(
  selectedFields: Observable<Map<string, FieldPrefillMode>>,
  form: FormWithPrefill,
) {
  const newFields = new Map<string, FieldPrefillMode>();
  form.prefillFields.forEach(field => {
    if (field.canAcceptFromUrl && field.isReference) {
      newFields.set(field.colId, FieldPrefillMode.EDITABLE);
    }
  });
  selectedFields.set(newFields);
}

const cssModalTitle = styled("div", `
  font-size: ${vars.xxxlargeFontSize};
  font-weight: ${vars.headerControlTextWeight};
  color: ${theme.text};
  margin: 0 0 16px 0;
  line-height: 32px;
  overflow-wrap: break-word;
`);

const cssModalBody = styled("div", `
  color: ${theme.text};
  margin: 16px 0;
  overflow-wrap: break-word;
`);

const cssModalButtons = styled("div", `
  margin: 40px 0 0 0;
  & > button,
  & > .${cssButton.className} {
    margin: 0 8px 0 0;
  }
`);

const cssFormSelectSection = styled("div", `
  margin-bottom: 24px;
`);

const cssFormLabel = styled("label", `
  display: block;
  font-weight: ${vars.headerControlTextWeight};
  color: ${theme.text};
  margin-bottom: 8px;
`);

const cssSelect = styled("select", `
  width: 100%;
  padding: 8px 12px;
  border: 1px solid ${theme.controlBorder};
  border-radius: 4px;
  background-color: ${theme.controlBg};
  color: ${theme.text};
  font-size: ${vars.mediumFontSize};
  cursor: pointer;
  &:focus {
    outline: none;
    border-color: ${theme.controlPrimaryBorder};
    box-shadow: 0 0 0 2px ${theme.controlPrimaryShadow};
  }
`);

const cssFieldSelectSection = styled("div", `
  margin-bottom: 16px;
`);

const cssFieldList = styled("div", `
  max-height: 200px;
  overflow-y: auto;
  border: 1px solid ${theme.controlBorder};
  border-radius: 4px;
  background-color: ${theme.controlBg};
`);

const cssFieldItem = styled("div", `
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  border-bottom: 1px solid ${theme.controlBorder};
  &:last-child {
    border-bottom: none;
  }
  &:hover {
    background-color: ${theme.hover};
  }
`);

const cssModeSelect = styled("select", `
  padding: 4px 8px;
  border: 1px solid ${theme.controlBorder};
  border-radius: 4px;
  background-color: ${theme.controlBg};
  color: ${theme.text};
  font-size: ${vars.smallFontSize};
  cursor: pointer;
  min-width: 140px;
  &:focus {
    outline: none;
    border-color: ${theme.controlPrimaryBorder};
    box-shadow: 0 0 0 2px ${theme.controlPrimaryShadow};
  }
`);

const cssCheckboxInput = styled("input", `
  margin-right: 12px;
  cursor: pointer;
`);

const cssFieldLabel = styled("span", `
  color: ${theme.text};
  font-size: ${vars.mediumFontSize};
  flex: 1;
  margin-right: 12px;
`);

const cssFieldHint = styled("span", `
  margin-left: 8px;
  color: ${theme.lightText};
  font-size: ${vars.smallFontSize};
`);

const cssResultSection = styled("div", `
  margin-top: 24px;
  padding-top: 24px;
  border-top: 1px solid ${theme.controlBorder};
`);

const cssResultLabel = styled("div", `
  font-weight: ${vars.headerControlTextWeight};
  color: ${theme.text};
  margin-bottom: 12px;
`);

const cssUrlBox = styled("div", `
  display: flex;
  margin-bottom: 16px;
`);

const cssUrlInput = styled("input", `
  flex: 1;
  padding: 8px 12px;
  border: 1px solid ${theme.controlBorder};
  border-radius: 4px;
  background-color: ${theme.controlBg};
  color: ${theme.text};
  font-size: ${vars.smallFontSize};
  font-family: ${vars.monoFontFamily};
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`);

const cssResultButtons = styled("div", `
  display: flex;
  gap: 12px;
`);

const cssCopyButton = styled(cssButton, `
  background-color: ${theme.controlPrimaryBg};
  color: ${theme.controlPrimaryFg};
  &:hover {
    background-color: ${theme.controlPrimaryHoverBg};
  }
`);

const cssOpenButton = styled(cssButton, `
  background-color: ${theme.controlSecondaryBg};
  color: ${theme.controlSecondaryFg};
  &:hover {
    background-color: ${theme.controlSecondaryHoverBg};
  }
`);
