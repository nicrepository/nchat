package filepolicy

import (
	"context"
	"encoding/xml"
	"fmt"
	"net/url"
	"path"
	"regexp"
	"strings"

	"github.com/nicrepository/nchat/libs/go/platform/documentguard"
)

// A workbook may read cells of another workbook (Excel "external links"). The
// package then carries an externalLink part with the other book's cached values,
// and an External relationship naming where that book lives. Excel only reads
// the target again when the person accepts "update links", so the content is
// passive; what is refused is the target Windows would reach for on its own
// credentials (UNC, file:// with a host, plain http, smb, ftp) and every link
// kind that runs or embeds something (ddeLink, oleLink).

const (
	spreadsheetNS       = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
	strictSpreadsheetNS = "http://purl.oclc.org/ooxml/spreadsheetml/main"
	xlPathMissingRel    = "http://schemas.microsoft.com/office/2006/relationships/xlExternalLinkPath/xlPathMissing"
	maxLinkTargetBytes  = 2048
)

var (
	externalLinkPartName = regexp.MustCompile(`^xl/externallinks/externallink[1-9][0-9]{0,3}\.xml$`)
	externalLinkRelsName = regexp.MustCompile(`^xl/externallinks/_rels/externallink[1-9][0-9]{0,3}\.xml\.rels$`)
	uriScheme            = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.-]*:`)
	localDrivePath       = regexp.MustCompile(`^[A-Za-z]:[\\/]`)
)

// workbookLink judges the two relationships an external link is made of. It
// reports whether the relationship was one of them; anything else continues
// through the ordinary relationship rules, which refuse both kinds.
func (r *relationshipIndex) workbookLink(e xml.StartElement) (bool, error) {
	lower := strings.ToLower(r.name)
	linkRels := externalLinkRelsName.MatchString(lower)
	switch attr(e, "Type") {
	case officeRelsNS + "externalLink", strictOfficeRelsNS + "/externalLink":
		return true, r.externalLinkPart(e)
	case officeRelsNS + "externalLinkPath", strictOfficeRelsNS + "/externalLinkPath", xlPathMissingRel:
		if !linkRels || attr(e, "TargetMode") != "External" || !externalLinkTarget(attr(e, "Target")) {
			return true, fmt.Errorf("%w: relationship type externallinkpath", errActive)
		}
		r.archive.externalLinkParts[lower] = true
		if r.archive.externalLinkPathIDs[lower] == nil {
			r.archive.externalLinkPathIDs[lower] = map[string]bool{}
		}
		r.archive.externalLinkPathIDs[lower][attr(e, "Id")] = true
		return true, nil
	}
	if linkRels {
		// A link part names where the other workbook is and nothing else: a
		// hyperlink or any other relationship here would ride on a part that
		// inspectEntry no longer judges.
		return true, fmt.Errorf("%w: external link relationship %s", errActive, logToken(path.Base(attr(e, "Type"))))
	}
	return false, nil
}

func (r *relationshipIndex) externalLinkPart(e xml.StartElement) error {
	refused := fmt.Errorf("%w: relationship type externallink", errActive)
	if r.main.root != "workbook" || !strings.EqualFold(r.name, "xl/_rels/workbook.xml.rels") || attr(e, "TargetMode") == "External" {
		return refused
	}
	target, err := documentguard.Resolve(path.Join("xl", "source.xml"), attr(e, "Target"), false, r.archive.hasPart)
	if err != nil || !externalLinkPartName.MatchString(strings.ToLower(target)) {
		return refused
	}
	body, err := r.archive.part(r.ctx, target)
	if err != nil {
		return err
	}
	bookID, err := validateExternalLinkPart(r.ctx, body)
	if err != nil {
		return err
	}
	r.archive.externalLinkParts[strings.ToLower(target)] = true
	r.archive.externalBookIDs[strings.ToLower(target)] = bookID
	return nil
}

// validatedExternalLink reports whether a part was admitted as an external
// link: the externalLink part itself, or its relationships once that part was.
// The externalBook must point at an admitted externalLinkPath of its own
// relationships part, so a link part cannot borrow any other relationship.
func (z *zipInspection) validatedExternalLink(name string) bool {
	lower := strings.ToLower(name)
	if externalLinkPartName.MatchString(lower) {
		rels := "xl/externallinks/_rels/" + path.Base(lower) + ".rels"
		return z.externalLinkParts[lower] && z.externalLinkParts[rels] && z.externalLinkPathIDs[rels][z.externalBookIDs[lower]]
	}
	if externalLinkRelsName.MatchString(lower) {
		source := path.Join("xl/externallinks", strings.TrimSuffix(path.Base(lower), ".rels"))
		return z.externalLinkParts[lower] && z.validatedExternalLink(source)
	}
	return false
}

// externalLinkElements is the whole vocabulary an admitted externalLink part may
// use: one externalBook with sheet names, defined names and cached cell values.
var externalLinkElements = map[string]bool{
	"externalLink": true, "externalBook": true, "sheetNames": true, "sheetName": true,
	"definedNames": true, "definedName": true, "sheetDataSet": true, "sheetData": true,
	"row": true, "cell": true, "v": true,
}

// validateExternalLinkPart returns the externalBook's r:id, the relationship
// that must name the other workbook.
func validateExternalLinkPart(ctx context.Context, b []byte) (string, error) {
	books, bookID := 0, ""
	err := validateXML(ctx, b, func(e xml.StartElement, depth int) error {
		if (e.Name.Space != spreadsheetNS && e.Name.Space != strictSpreadsheetNS) || !externalLinkElements[e.Name.Local] {
			return fmt.Errorf("%w: external link element %s", errActive, logToken(e.Name.Local))
		}
		switch {
		case depth == 1 && e.Name.Local != "externalLink", depth > 1 && e.Name.Local == "externalLink":
			return errStructure
		case e.Name.Local == "externalBook":
			if books++; books > 1 || depth != 2 {
				return errStructure
			}
			bookID = relationshipID(e)
		case e.Name.Local == "definedName":
			if refersTo := strings.TrimPrefix(attr(e, "refersTo"), "="); refersTo != "" && !passiveXLSXFormula(refersTo) {
				return fmt.Errorf("%w: external link defined name", errActive)
			}
		}
		return nil
	})
	if err == nil && bookID == "" {
		err = errStructure
	}
	return bookID, err
}

func relationshipID(e xml.StartElement) string {
	for _, a := range e.Attr {
		if a.Name.Local == "id" && (a.Name.Space == strings.TrimSuffix(officeRelsNS, "/") || a.Name.Space == strictOfficeRelsNS) {
			return a.Value
		}
	}
	return ""
}

// externalLinkTarget admits where the other workbook lives when reaching it
// cannot hand anyone the reader's Windows credentials: a local drive path
// (C:\..., file:///C:/..., /C:/...), a local POSIX path, a path relative to this
// workbook, or https. UNC and every other scheme are refused.
func externalLinkTarget(t string) bool {
	if t == "" || len(t) > maxLinkTargetBytes || t != strings.TrimSpace(t) || strings.HasPrefix(t, `\`) {
		return false
	}
	for _, r := range t {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	lower := strings.ToLower(t)
	if strings.HasPrefix(lower, "https://") {
		u, err := url.Parse(t)
		return err == nil && u.Host != "" && u.User == nil && !strings.ContainsAny(u.Host, `\%`)
	}
	// Outside https nothing is percent-decoded: an encoded separator is how a
	// UNC path would hide from the checks below.
	if strings.Contains(t, "%") {
		return false
	}
	normal := strings.ReplaceAll(t, `\`, "/")
	if strings.HasPrefix(normal, "//") {
		return false
	}
	if localDrivePath.MatchString(normal) {
		return true
	}
	if rest, ok := strings.CutPrefix(lower, "file:///"); ok {
		return localDrivePath.MatchString(strings.ReplaceAll(rest, `\`, "/"))
	}
	if strings.HasPrefix(normal, "/") {
		return true
	}
	return !uriScheme.MatchString(normal)
}

// admittedLinkRelationship lets the document guard, which every Office part
// also passes, skip exactly the link relationships workbookLink admitted: an
// externalLink whose part was validated, and an externalLinkPath of a validated
// link part whose target still passes externalLinkTarget. Nil elsewhere.
func (z *zipInspection) admittedLinkRelationship(part string) func(xml.StartElement) bool {
	lower := strings.ToLower(part)
	workbook := lower == "xl/_rels/workbook.xml.rels"
	if !workbook && (!externalLinkRelsName.MatchString(lower) || !z.validatedExternalLink(part)) {
		return nil
	}
	return func(e xml.StartElement) bool {
		switch attr(e, "Type") {
		case officeRelsNS + "externalLink", strictOfficeRelsNS + "/externalLink":
			if !workbook || attr(e, "TargetMode") == "External" {
				return false
			}
			target, err := documentguard.Resolve(path.Join("xl", "source.xml"), attr(e, "Target"), false, z.hasPart)
			return err == nil && z.externalLinkParts[strings.ToLower(target)]
		case officeRelsNS + "externalLinkPath", strictOfficeRelsNS + "/externalLinkPath", xlPathMissingRel:
			return !workbook && attr(e, "TargetMode") == "External" && externalLinkTarget(attr(e, "Target"))
		}
		return false
	}
}
