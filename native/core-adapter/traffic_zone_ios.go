package coreadapter

// iOS 没有系统 IANA 时区数据库可供 Go 读取。
import _ "time/tzdata"
