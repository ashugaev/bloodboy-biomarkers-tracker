import { useCallback } from 'react'

import * as pdfjsLib from 'pdfjs-dist'
import { ZodError } from 'zod'
import { generateErrorMessage } from 'zod-error'

import { isAiRequestBlocked } from '@/openai/ai.errors'
import { ExtractionResult, extractionResultSchema, ExtractedBiomarker } from '@/openai/openai.biomarkers'
import { renderPageToBase64 } from '@/utils/pdf'
import { validateUcumCode } from '@/utils/ucum'

export interface PageExtractionResult {
    result: ExtractionResult | null
    pageIndex: number
    success: boolean
}

export interface ExtractionWithErrors {
    result: ExtractionResult
    failedPageIndices: number[]
    pageResults: Map<number, ExtractionResult | null>
    totalPages: number
}

interface UsePdfExtractionParams {
    extractBiomarkers: (imageBase64: string, followUpMessage?: string, model?: string) => Promise<ExtractionResult | null>
    onPageProgress?: (completedPages: number) => void
    onTotalPagesFound?: (totalPages: number) => void
}

export const usePdfExtraction = ({ extractBiomarkers, onPageProgress, onTotalPagesFound }: UsePdfExtractionParams) => {
    const extractPage = useCallback(async (
        page: pdfjsLib.PDFPageProxy,
        pageIndex: number,
        completedPagesRef: { current: number },
        model?: string,
        userFollowUp?: string,
    ): Promise<PageExtractionResult> => {
        const MAX_RETRIES = 1
        const imageBase64 = await renderPageToBase64(page)
        let retryCount = 0
        let parsedExtractionResult: ExtractionResult | null = null
        const followUpMessage: string[] = []
        if (userFollowUp) {
            followUpMessage.push(`HIGH PRIORITY USER REQUEST:\n${userFollowUp}`)
        }

        while (retryCount <= MAX_RETRIES) {
            try {
                const followUpText = followUpMessage.length > 0 ? followUpMessage.join('\n\n') : undefined
                const extractionResult = await extractBiomarkers(imageBase64, followUpText, model)

                if (extractionResult) {
                    try {
                        parsedExtractionResult = extractionResultSchema.parse(extractionResult)
                        if (parsedExtractionResult?.biomarkers) {
                            parsedExtractionResult.biomarkers = parsedExtractionResult.biomarkers.map(biomarker => ({
                                ...biomarker,
                                page: pageIndex + 1,
                            }))
                        }
                    } catch (error) {
                        let errorsInfo = ''
                        try {
                            if (error instanceof ZodError) {
                                errorsInfo = `Validation errors from previous attempt:\n${generateErrorMessage(error.issues)}`
                            } else {
                                errorsInfo = `Validation errors from previous attempt: ${error instanceof Error ? error.message : String(error)}`
                            }
                        } catch (stringifyError) {
                            console.error('Validator errors stringify failed', stringifyError)
                            errorsInfo = 'Validation errors from previous attempt - unable to extract'
                        }

                        console.error('JSON Validation failed:', errorsInfo)

                        followUpMessage.push(`VALIDATION ERRORS FROM PREVIOUS ATTEMPT:\n${errorsInfo}\n\nPlease fix these errors and return valid JSON according to the schema.`)
                        throw new Error('Validation failed')
                    }

                    if (!parsedExtractionResult?.biomarkers) {
                        throw new Error('Validation failed')
                    }

                    const validBiomarkers = parsedExtractionResult.biomarkers.filter(b => {
                        if (!b.ucumCode) return true
                        return validateUcumCode(b.ucumCode)
                    })

                    const invalidUcumBiomarkers = parsedExtractionResult.biomarkers
                        .filter(b => {
                            if (!b.ucumCode) return false
                            return !validateUcumCode(b.ucumCode)
                        })
                        .map(b => b.name)
                        .filter((name): name is string => !!name)

                    if (invalidUcumBiomarkers.length > 0) {
                        console.warn(`UCUM validation failed for: ${invalidUcumBiomarkers.join(', ')}`)

                        if (validBiomarkers.length > 0) {
                            parsedExtractionResult = {
                                ...parsedExtractionResult,
                                biomarkers: validBiomarkers,
                            }
                        }

                        followUpMessage.push(`VALIDATION ERRORS FROM PREVIOUS ATTEMPT:\nUCUM validation failed for the following biomarkers: ${invalidUcumBiomarkers.join(', ')}. Please provide valid UCUM csCode for these biomarkers.`)
                        throw new Error('Invalid UCUM codes')
                    }

                    break
                }
            } catch (error) {
                if (isAiRequestBlocked(error)) throw error
                retryCount++
                if (retryCount > MAX_RETRIES) {
                    console.error(`Failed to extract page ${pageIndex + 1} after ${MAX_RETRIES + 1} attempts:`, error)
                }
            }
        }

        completedPagesRef.current++
        onPageProgress?.(completedPagesRef.current)
        return {
            result: parsedExtractionResult,
            pageIndex,
            success: parsedExtractionResult !== null,
        }
    }, [extractBiomarkers, onPageProgress])

    const extractFromPdf = useCallback(async (
        arrayBuffer: ArrayBuffer,
        failedPageIndices?: number[],
        model?: string,
        existingPageResults?: Map<number, ExtractionResult | null>,
        userFollowUp?: string,
    ): Promise<ExtractionWithErrors> => {
        const pdfDocument = await pdfjsLib.getDocument({ data: arrayBuffer }).promise
        const numPages = pdfDocument.numPages

        onTotalPagesFound?.(numPages)

        const pagePromises: Array<Promise<pdfjsLib.PDFPageProxy>> = []
        for (let i = 1; i <= numPages; i++) {
            pagePromises.push(pdfDocument.getPage(i))
        }
        const pages = await Promise.all(pagePromises)

        const pageResults = existingPageResults ? new Map(existingPageResults) : new Map<number, ExtractionResult | null>()

        const completedPagesRef = { current: existingPageResults ? Array.from(existingPageResults.values()).filter(r => r !== null).length : 0 }
        const pagesToExtract = failedPageIndices && failedPageIndices.length > 0
            ? failedPageIndices.map(index => ({
                page: pages[index],
                index,
            }))
            : pages.map((page, index) => ({
                page,
                index,
            }))

        const pagesExtractionResults = await Promise.all(
            pagesToExtract.map(({ page, index }) => extractPage(page, index, completedPagesRef, model, userFollowUp)),
        )

        const attemptedPageIndices = new Set(pagesToExtract.map(({ index }) => index))
        const failedIndices: number[] = []

        for (const pageResult of pagesExtractionResults) {
            if (!pageResult.success) {
                failedIndices.push(pageResult.pageIndex)
                pageResults.set(pageResult.pageIndex, null)
            } else {
                pageResults.set(pageResult.pageIndex, pageResult.result)
            }
        }

        let labName = ''
        let testDate = ''
        const allBiomarkers: ExtractedBiomarker[] = []

        for (let i = 0; i < numPages; i++) {
            const pageResult = pageResults.get(i)
            if (!pageResult) {
                if (attemptedPageIndices.has(i) && !failedIndices.includes(i)) {
                    failedIndices.push(i)
                }
                continue
            }

            if (pageResult.labName && !labName) {
                labName = pageResult.labName
            }
            if (pageResult.testDate && !testDate) {
                testDate = pageResult.testDate
            }

            if (pageResult.biomarkers && pageResult.biomarkers.length > 0) {
                allBiomarkers.push(...pageResult.biomarkers)
            }
        }

        const result: ExtractionResult = {
            labName,
            testDate,
            biomarkers: allBiomarkers,
        }

        return {
            result,
            failedPageIndices: failedIndices,
            pageResults,
            totalPages: numPages,
        }
    }, [extractPage, onTotalPagesFound])

    return { extractFromPdf }
}
