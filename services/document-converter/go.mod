module github.com/nicrepository/nchat/services/document-converter

go 1.26.12

require (
	github.com/nicrepository/nchat/libs/go/platform v0.0.0
	github.com/richardlehane/mscfb v1.0.7
)

require github.com/richardlehane/msoleps v1.0.6 // indirect

replace github.com/nicrepository/nchat/libs/go/platform => ../../libs/go/platform
